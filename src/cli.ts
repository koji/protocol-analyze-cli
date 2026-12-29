#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { ANALYZERS } from './analyzers.js'
import { createLogger } from './logger.js'
import { HELP_TEXT } from './constatns.js'
import type { Logger } from './logger.js'
import {
  acquireAnalyzer,
  cleanCache,
  CommandCancelledError,
  ensureAnalyzer,
  getProfileStatus,
  validatePythonExecutable,
} from './provision.js'
import type {
  AnalyzerLease,
  CleanCacheOptions,
  CommandRunner,
  EnsureAnalyzerOptions,
  ProfileStatusOptions,
} from './provision.js'
import { runAnalyzer, validateAnalyzerOptions } from './runAnalyzer.js'
import type { AnalyzerLaunch } from './runAnalyzer.js'
import type { CliOptions, RobotProfile } from './types.js'

interface AnalyzeValues {
  'json-output': string | undefined
  check: boolean
  'rtp-values': string | undefined
  'rtp-files': string | undefined
  'log-output': string | undefined
  'log-level': string | undefined
  leaks: boolean
  'leaks-debug': boolean
  'robot-type': string | undefined
  'flex-python': string | undefined
  'ot2-python': string | undefined
  overwrite: boolean
  verbose: boolean
}

interface EnvValues {
  profile: string | undefined
  yes: boolean
  verbose: boolean
}

export interface CliDeps {
  cacheRoot?: string
  runCommand?: CommandRunner
  launchAnalyzer?: (python: string) => AnalyzerLaunch
  promptRobotProfile?: () => Promise<RobotProfile>
  confirmOverwrite?: (filePath: string) => Promise<boolean>
}

const DEFAULT_OUTPUT_SENTINEL = '\u0000__protocol_analyze_default_output__'
const OUTPUT_OPTION_NAMES = new Set(['--json-output'])

const COMMON_OPTIONS = {
  verbose: { type: 'boolean', default: false },
} as const

const ANALYZE_OPTIONS = {
  ...COMMON_OPTIONS,
  'json-output': { type: 'string' },
  check: { type: 'boolean', default: false },
  'rtp-values': { type: 'string' },
  'rtp-files': { type: 'string' },
  'log-output': { type: 'string' },
  'log-level': { type: 'string' },
  leaks: { type: 'boolean', default: false },
  'leaks-debug': { type: 'boolean', default: false },
  'robot-type': { type: 'string' },
  'flex-python': { type: 'string' },
  'ot2-python': { type: 'string' },
  overwrite: { type: 'boolean', default: false },
} as const

const ENV_OPTIONS = {
  ...COMMON_OPTIONS,
  profile: { type: 'string' },
  yes: { type: 'boolean', default: false },
} as const

function provisionOptions(deps: CliDeps, log: Logger): EnsureAnalyzerOptions {
  return {
    logger: log,
    ...(deps.cacheRoot !== undefined ? { cacheRoot: deps.cacheRoot } : {}),
    ...(deps.runCommand !== undefined ? { runCommand: deps.runCommand } : {}),
  }
}

function profileStatusOptions(deps: CliDeps): ProfileStatusOptions {
  return {
    ...(deps.cacheRoot !== undefined ? { cacheRoot: deps.cacheRoot } : {}),
    ...(deps.runCommand !== undefined ? { runCommand: deps.runCommand } : {}),
  }
}

function cleanCacheOptions(deps: CliDeps): CleanCacheOptions {
  return deps.cacheRoot !== undefined ? { cacheRoot: deps.cacheRoot } : {}
}

function parseRobotProfile(value: string): RobotProfile {
  if (value === 'ot2' || value === 'flex') return value
  throw new Error(`--robot-type must be ot2 or flex: ${value}`)
}

function robotTypeForProfile(profile: RobotProfile): string {
  return profile === 'flex' ? 'OT-3 Standard' : 'OT-2 Standard'
}

function askQuestion(
  rl: ReturnType<typeof createInterface>,
  prompt: string,
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false
    const onClose = () => {
      if (settled) return
      settled = true
      resolve(null)
    }
    rl.once('close', onClose)
    rl.question(prompt).then(
      (value) => {
        if (settled) return
        settled = true
        rl.off('close', onClose)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        resolve(null)
      },
    )
  })
}

export async function promptRobotProfile(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stderr,
): Promise<RobotProfile> {
  output.write('Select robotType\n' + '  1: ot2 (OT-2 Standard)\n' + '  2: flex (OT-3 Standard)\n')
  const rl = createInterface({ input, output })
  try {
    while (true) {
      const answer = await askQuestion(rl, 'Choice> ')
      if (answer === null) {
        throw new Error('robotType selection was cancelled. Specify --robot-type ot2|flex')
      }
      const normalized = answer.trim().toLowerCase()
      if (normalized === '1' || normalized === 'ot2' || normalized === 'ot-2') return 'ot2'
      if (
        normalized === '2' ||
        normalized === 'flex' ||
        normalized === 'ot-3' ||
        normalized === 'ot3'
      ) {
        return 'flex'
      }
      output.write('Enter 1 (ot2) or 2 (flex)\n')
    }
  } finally {
    rl.close()
  }
}

export async function promptOverwrite(
  filePath: string,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stderr,
): Promise<boolean> {
  output.write(`Output path already exists: ${filePath}\n`)
  const rl = createInterface({ input, output })
  try {
    const answer = await askQuestion(rl, 'Overwrite? [y/N] ')
    return answer !== null && /^y(es)?$/i.test(answer.trim())
  } finally {
    rl.close()
  }
}

function normalizeOptionalOutputArgs(args: string[]): string[] {
  const normalized: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') {
      normalized.push(...args.slice(i))
      break
    }
    if (OUTPUT_OPTION_NAMES.has(arg)) {
      const next = args[i + 1]
      if (next === undefined || (next.startsWith('-') && next !== '-')) {
        normalized.push(`${arg}=${DEFAULT_OUTPUT_SENTINEL}`)
        continue
      }
      normalized.push(arg, next)
      i++
      continue
    }
    normalized.push(arg)
  }
  return normalized
}

function deriveOutputPath(inputPath: string, suffix: string): string {
  const parsed = path.parse(inputPath)
  return path.join(parsed.dir, `${parsed.name}${suffix}`)
}

async function resolveDefaultOutputs(
  positionals: string[],
  values: AnalyzeValues,
): Promise<{ jsonOutput?: string }> {
  const wantsJson = values['json-output'] === DEFAULT_OUTPUT_SENTINEL
  if (!wantsJson) return {}
  if (positionals.length !== 1) {
    throw new Error('--json-output without a value requires exactly one input file')
  }
  const input = positionals[0]!
  const stat = await fs.promises.stat(input)
  if (stat.isDirectory()) {
    throw new Error('Specify a path for --json-output when analyzing a directory')
  }
  return { jsonOutput: deriveOutputPath(input, '.analysis.json') }
}

async function outputFileExists(target: string): Promise<boolean> {
  try {
    await fs.promises.access(target)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

interface OverwriteDecision {
  proceed: boolean
  overwriteAuthorized: boolean
}

async function confirmOverwrites(
  options: CliOptions,
  overwrite: boolean,
  deps: CliDeps,
  log: Logger,
): Promise<OverwriteDecision> {
  const target = options.jsonOutput
  if (target === undefined || target === '-') {
    return { proceed: true, overwriteAuthorized: overwrite }
  }
  if (overwrite) return { proceed: true, overwriteAuthorized: true }
  if (!(await outputFileExists(target))) {
    return { proceed: true, overwriteAuthorized: false }
  }
  if (deps.confirmOverwrite !== undefined) {
    if (!(await deps.confirmOverwrite(target))) {
      log.info('Overwrite cancelled')
      return { proceed: false, overwriteAuthorized: false }
    }
    return { proceed: true, overwriteAuthorized: true }
  }
  if (!process.stdin.isTTY) {
    throw new Error(
      `Output path already exists: ${target}. Use --overwrite to replace it or choose a different output path`,
    )
  }
  if (!(await promptOverwrite(target, process.stdin, process.stderr))) {
    log.info('Overwrite cancelled')
    return { proceed: false, overwriteAuthorized: false }
  }
  return { proceed: true, overwriteAuthorized: true }
}

async function validateInputPaths(inputs: string[]): Promise<void> {
  for (const input of inputs) {
    try {
      await fs.promises.stat(input)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`Input path not found: ${input}`)
      }
      throw error
    }
  }
}

async function handleAnalyze(
  positionals: string[],
  values: AnalyzeValues,
  log: Logger,
  deps: CliDeps,
): Promise<number> {
  if (positionals.length === 0) {
    throw new Error('Specify a protocol file to analyze')
  }
  const profileFromFlag =
    values['robot-type'] !== undefined ? parseRobotProfile(values['robot-type']) : undefined
  const rawOptions: CliOptions = {
    inputs: positionals,
    check: values.check,
    leaks: values.leaks,
    leaksDebug: values['leaks-debug'],
    verbose: values.verbose,
    ...(values['json-output'] !== undefined ? { jsonOutput: values['json-output'] } : {}),
    ...(values['rtp-values'] !== undefined ? { rtpValues: values['rtp-values'] } : {}),
    ...(values['rtp-files'] !== undefined ? { rtpFiles: values['rtp-files'] } : {}),
    ...(values['log-output'] !== undefined ? { logOutput: values['log-output'] } : {}),
    ...(values['log-level'] !== undefined ? { logLevel: values['log-level'] } : {}),
    ...(values['flex-python'] !== undefined ? { flexPython: values['flex-python'] } : {}),
    ...(values['ot2-python'] !== undefined ? { ot2Python: values['ot2-python'] } : {}),
  }

  validateAnalyzerOptions(rawOptions)
  await validateInputPaths(positionals)
  const defaultOutputs = await resolveDefaultOutputs(positionals, values)
  const options: CliOptions = {
    ...rawOptions,
    ...(values['json-output'] === DEFAULT_OUTPUT_SENTINEL && defaultOutputs.jsonOutput !== undefined
      ? { jsonOutput: defaultOutputs.jsonOutput }
      : {}),
  }
  const overwriteDecision = await confirmOverwrites(options, values.overwrite, deps, log)
  if (!overwriteDecision.proceed) return values.check ? 1 : 0
  if (overwriteDecision.overwriteAuthorized) {
    options.overwrite = true
  }

  let profile: RobotProfile
  if (profileFromFlag !== undefined) {
    profile = profileFromFlag
  } else if (deps.promptRobotProfile !== undefined) {
    profile = await deps.promptRobotProfile()
  } else if (process.stdin.isTTY) {
    profile = await promptRobotProfile(process.stdin, process.stderr)
  } else {
    throw new Error('Specify --robot-type ot2|flex (cannot prompt in a non-interactive shell)')
  }

  log.debug(`robotType=${robotTypeForProfile(profile)} profile=${profile}`)

  const flexPython =
    options.flexPython !== undefined
      ? await validatePythonExecutable(options.flexPython)
      : undefined
  const ot2Python =
    options.ot2Python !== undefined ? await validatePythonExecutable(options.ot2Python) : undefined
  const overrideEntries = [
    { flag: '--flex-python', profile: 'flex', python: flexPython },
    { flag: '--ot2-python', profile: 'ot2', python: ot2Python },
  ] as const
  const unusedOverride = overrideEntries.find(
    (entry) => entry.python !== undefined && entry.profile !== profile,
  )
  if (unusedOverride !== undefined) {
    log.info(`Warning: profile is ${profile}, so ${unusedOverride.flag} will not be used`)
  }

  const selectedOverride = overrideEntries.find((entry) => entry.profile === profile)?.python
  const spec = profile === 'flex' ? ANALYZERS.flex : ANALYZERS.ot2
  let python: string
  let lease: AnalyzerLease | undefined
  if (selectedOverride !== undefined) {
    python = selectedOverride
  } else {
    lease = await acquireAnalyzer(spec, provisionOptions(deps, log))
    python = lease.python
  }
  try {
    const launch = deps.launchAnalyzer !== undefined ? deps.launchAnalyzer(python) : python
    return await runAnalyzer(launch, options, log)
  } finally {
    if (lease !== undefined) await lease.release()
  }
}

async function handleEnvCommand(
  positionals: string[],
  values: EnvValues,
  log: Logger,
  deps: CliDeps,
): Promise<number> {
  const subcommand = positionals[0]
  if (positionals.length > 1) {
    throw new Error(
      `env ${subcommand ?? ''} does not accept extra positional arguments. Use --profile to select a profile`,
    )
  }
  if (subcommand === 'setup') {
    for (const spec of [ANALYZERS.flex, ANALYZERS.ot2]) {
      const python = await ensureAnalyzer(spec, provisionOptions(deps, log))
      log.info(`[protocol-analyze] ${spec.profile}: ready (${python})`)
    }
    return 0
  }
  if (subcommand === 'status') {
    for (const spec of [ANALYZERS.flex, ANALYZERS.ot2]) {
      const status = await getProfileStatus(spec, profileStatusOptions(deps))
      if (status.ready) {
        const result =
          status.error == null
            ? `opentrons ${status.version}`
            : `python check failed: ${status.error}`
        process.stdout.write(`${status.profile}: ready ${status.dir} (${result})\n`)
      } else {
        process.stdout.write(
          `${status.profile}: not ready ${status.dir} (${status.error ?? 'unknown'})\n`,
        )
      }
    }
    return 0
  }
  if (subcommand === 'clean') {
    let target: RobotProfile | 'all' = 'all'
    if (values.profile !== undefined) {
      if (values.profile !== 'flex' && values.profile !== 'ot2') {
        throw new Error('--profile must be flex or ot2')
      }
      target = values.profile
    }
    if (!values.yes) {
      if (!process.stdin.isTTY) {
        throw new Error('Specify --yes in a non-interactive shell')
      }
      const prompt =
        target === 'all'
          ? 'Delete the entire analyzer cache? [y/N] '
          : `Delete the ${target} analyzer cache? [y/N] `
      const rl = createInterface({ input: process.stdin, output: process.stderr })
      try {
        const answer = await rl.question(prompt)
        if (!/^y(es)?$/i.test(answer.trim())) {
          log.info('Cancelled')
          return 0
        }
      } finally {
        rl.close()
      }
    }
    const removed = await cleanCache(target, {
      ...cleanCacheOptions(deps),
      logger: log,
    })
    if (removed.length === 0) {
      process.stdout.write('No analyzer cache to delete\n')
    } else {
      process.stdout.write(`${removed.join('\n')}\n`)
    }
    return 0
  }
  throw new Error('Specify an env subcommand (setup | status | clean)')
}

function readPackageVersion(): string {
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null) {
      const version = (parsed as Record<string, unknown>)['version']
      if (typeof version === 'string') return version
    }
  } catch {
    // Fall through to the placeholder below.
  }
  return 'unknown'
}

export async function runCli(argv: string[], logger?: Logger, deps: CliDeps = {}): Promise<number> {
  const rawArgs = [...argv]
  const terminatorIndex = rawArgs.indexOf('--')
  const optionArgs = terminatorIndex === -1 ? rawArgs : rawArgs.slice(0, terminatorIndex)
  if (optionArgs.includes('--help') || optionArgs.includes('-h')) {
    process.stdout.write(HELP_TEXT)
    return 0
  }
  if (optionArgs.includes('--version') || optionArgs.includes('-v')) {
    process.stdout.write(`${readPackageVersion()}\n`)
    return 0
  }

  let command: 'analyze' | 'env' = 'analyze'
  const first = rawArgs[0]
  if (first === 'env' || first === 'analyze') {
    command = first
    rawArgs.shift()
  }

  if (command === 'env') {
    const { values, positionals } = parseArgs({
      args: rawArgs,
      allowPositionals: true,
      options: ENV_OPTIONS,
    })
    const log = logger ?? createLogger({ verbose: values.verbose })
    return await handleEnvCommand(positionals, values as EnvValues, log, deps)
  }

  const { values, positionals } = parseArgs({
    args: normalizeOptionalOutputArgs(rawArgs),
    allowPositionals: true,
    options: ANALYZE_OPTIONS,
  })
  const log = logger ?? createLogger({ verbose: values.verbose })
  return await handleAnalyze(positionals, values as AnalyzeValues, log, deps)
}

function isDirectRun(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

async function main(): Promise<void> {
  try {
    const code = await runCli(process.argv.slice(2))
    process.exitCode = code
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = error instanceof CommandCancelledError ? error.exitCode : 2
  }
}

if (isDirectRun()) {
  void main()
}
