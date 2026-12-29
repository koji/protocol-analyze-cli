#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { ANALYZERS } from './analyzers.js'
import { createLogger } from './logger.js'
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
  'human-json-output': string | undefined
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
const OUTPUT_OPTION_NAMES = new Set(['--json-output', '--human-json-output'])

const COMMON_OPTIONS = {
  verbose: { type: 'boolean', default: false },
} as const

const ANALYZE_OPTIONS = {
  ...COMMON_OPTIONS,
  'json-output': { type: 'string' },
  'human-json-output': { type: 'string' },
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

const HELP_TEXT = `Usage: protocol-analyze <command> [options]

Commands:
  analyze <files...>   Analyze protocols (default)
  env setup            Build both flex and ot2 analyzer environments
  env status           Show cache status and python check results
  env clean            Delete analyzer cache

Analyze options:
  --json-output [path | -]        Write machine-readable JSON (default: <input>.analysis.json)
  --human-json-output [path | -]  Write human-readable JSON (default: <input>.human.json)
  --check                         Validate the analysis result
  --rtp-values <path>             Forwarded to the Python CLI
  --rtp-files <path>              Forwarded to the Python CLI
  --log-output <path>             Forwarded to the Python CLI
  --log-level <level>             Forwarded to the Python CLI
  --leaks, --leaks-debug          Forwarded to the Python CLI
  --robot-type ot2|flex           Analyzer profile (prompted when omitted)
  --flex-python <path>            Use the specified Python for flex
  --ot2-python <path>             Use the specified Python for ot2
  --overwrite                     Overwrite existing output files without prompting
  --verbose                       Write wrapper diagnostics to stderr

Env clean options:
  --profile flex|ot2              Delete only the selected profile
  --yes                           Skip the confirmation prompt

Other:
  --help, -h                      Show this help
  --version                       Show the version
`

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
  throw new Error(`--robot-type は ot2 または flex を指定してください: ${value}`)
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
  output.write(
    'robotType を選択してください\n' + '  1: ot2 (OT-2 Standard)\n' + '  2: flex (OT-3 Standard)\n',
  )
  const rl = createInterface({ input, output })
  try {
    while (true) {
      const answer = await askQuestion(rl, '選択> ')
      if (answer === null) {
        throw new Error(
          'robotType の選択が中断されました。--robot-type ot2|flex を指定してください',
        )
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
      output.write('1 (ot2) または 2 (flex) を入力してください\n')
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
  output.write(`出力先が既に存在します: ${filePath}\n`)
  const rl = createInterface({ input, output })
  try {
    const answer = await askQuestion(rl, '上書きしますか? [y/N] ')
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
): Promise<{ jsonOutput?: string; humanJsonOutput?: string }> {
  const wantsJson = values['json-output'] === DEFAULT_OUTPUT_SENTINEL
  const wantsHuman = values['human-json-output'] === DEFAULT_OUTPUT_SENTINEL
  if (!wantsJson && !wantsHuman) return {}
  if (positionals.length !== 1) {
    throw new Error(
      '--json-output / --human-json-output を値なしで指定する場合は入力ファイルを 1 つにしてください',
    )
  }
  const input = positionals[0]!
  const stat = await fs.promises.stat(input)
  if (stat.isDirectory()) {
    throw new Error(
      'ディレクトリ入力では --json-output / --human-json-output にパスを指定してください',
    )
  }
  return {
    ...(wantsJson ? { jsonOutput: deriveOutputPath(input, '.analysis.json') } : {}),
    ...(wantsHuman ? { humanJsonOutput: deriveOutputPath(input, '.human.json') } : {}),
  }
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

async function confirmOverwrites(
  options: CliOptions,
  overwrite: boolean,
  deps: CliDeps,
  log: Logger,
): Promise<boolean> {
  const targets = [
    ...new Set(
      [options.jsonOutput, options.humanJsonOutput].filter(
        (target): target is string => target !== undefined && target !== '-',
      ),
    ),
  ]
  for (const target of targets) {
    if (overwrite) continue
    if (!(await outputFileExists(target))) continue
    if (deps.confirmOverwrite !== undefined) {
      if (!(await deps.confirmOverwrite(target))) {
        log.info('上書きをキャンセルしました')
        return false
      }
      continue
    }
    if (!process.stdin.isTTY) {
      throw new Error(
        `出力先が既に存在します: ${target}。上書きするには --overwrite を指定するか、別の出力先を指定してください`,
      )
    }
    if (!(await promptOverwrite(target, process.stdin, process.stderr))) {
      log.info('上書きをキャンセルしました')
      return false
    }
  }
  return true
}

async function validateInputPaths(inputs: string[]): Promise<void> {
  for (const input of inputs) {
    try {
      await fs.promises.stat(input)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`入力パスが見つかりません: ${input}`)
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
    throw new Error('解析するプロトコルファイルを指定してください')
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
    ...(values['human-json-output'] !== undefined
      ? { humanJsonOutput: values['human-json-output'] }
      : {}),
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
    ...(values['human-json-output'] === DEFAULT_OUTPUT_SENTINEL &&
    defaultOutputs.humanJsonOutput !== undefined
      ? { humanJsonOutput: defaultOutputs.humanJsonOutput }
      : {}),
  }
  if (!(await confirmOverwrites(options, values.overwrite, deps, log))) return 0

  let profile: RobotProfile
  if (profileFromFlag !== undefined) {
    profile = profileFromFlag
  } else if (deps.promptRobotProfile !== undefined) {
    profile = await deps.promptRobotProfile()
  } else if (process.stdin.isTTY) {
    profile = await promptRobotProfile(process.stdin, process.stderr)
  } else {
    throw new Error('--robot-type ot2|flex を指定してください (非対話環境では選択できません)')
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
    log.info(
      `警告: 選択されたプロファイルは ${profile} のため ${unusedOverride.flag} は使用されません`,
    )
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
      `env ${subcommand ?? ''} に追加の引数は指定できません。プロファイルは --profile で指定してください`,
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
        throw new Error('--profile は flex または ot2 を指定してください')
      }
      target = values.profile
    }
    if (!values.yes) {
      if (!process.stdin.isTTY) {
        throw new Error('非対話環境では --yes を指定してください')
      }
      const prompt =
        target === 'all'
          ? 'analyzer のキャッシュをすべて削除しますか? [y/N] '
          : `${target} の analyzer キャッシュを削除しますか? [y/N] `
      const rl = createInterface({ input: process.stdin, output: process.stderr })
      try {
        const answer = await rl.question(prompt)
        if (!/^y(es)?$/i.test(answer.trim())) {
          log.info('キャンセルしました')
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
      process.stdout.write('削除するキャッシュはありません\n')
    } else {
      process.stdout.write(`${removed.join('\n')}\n`)
    }
    return 0
  }
  throw new Error('env サブコマンドを指定してください (setup | status | clean)')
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
  if (optionArgs.includes('--version')) {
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
