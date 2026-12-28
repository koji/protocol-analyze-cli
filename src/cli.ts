#!/usr/bin/env node
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { ANALYZERS } from './analyzers.js'
import { detectRobotType, parseRobotTypeOverride } from './detectRobotType.js'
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
}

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
  --json-output <path | ->        Write analysis JSON (use - for stdout)
  --human-json-output <path | ->  Write human-readable JSON (use - for stdout)
  --check                         Validate the analysis result
  --rtp-values <path>             Forwarded to the Python CLI
  --rtp-files <path>              Forwarded to the Python CLI
  --log-output <path>             Forwarded to the Python CLI
  --log-level <level>             Forwarded to the Python CLI
  --leaks, --leaks-debug          Forwarded to the Python CLI
  --robot-type ot2|flex           Override robotType detection
  --flex-python <path>            Use the specified Python for flex
  --ot2-python <path>             Use the specified Python for ot2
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

async function handleAnalyze(
  positionals: string[],
  values: AnalyzeValues,
  log: Logger,
  deps: CliDeps,
): Promise<number> {
  if (positionals.length === 0) {
    throw new Error('解析するプロトコルファイルを指定してください')
  }
  const robotTypeOverride = parseRobotTypeOverride(values['robot-type'])
  const options: CliOptions = {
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
    ...(robotTypeOverride !== undefined ? { robotTypeOverride } : {}),
    ...(values['flex-python'] !== undefined ? { flexPython: values['flex-python'] } : {}),
    ...(values['ot2-python'] !== undefined ? { ot2Python: values['ot2-python'] } : {}),
  }

  validateAnalyzerOptions(options)

  const detection = await detectRobotType(options)
  log.debug(
    `robotType=${detection.robotType} profile=${detection.profile}` +
      (detection.apiVersion != null ? ` apiLevel=${detection.apiVersion}` : '') +
      (detection.schemaVersion != null ? ` schemaVersion=${detection.schemaVersion}` : '') +
      (detection.message != null ? ` (${detection.message})` : ''),
  )

  const overrideEntries = [
    { flag: '--flex-python', profile: 'flex', python: options.flexPython },
    { flag: '--ot2-python', profile: 'ot2', python: options.ot2Python },
  ] as const
  for (const entry of overrideEntries) {
    if (entry.python !== undefined) await validatePythonExecutable(entry.python)
  }
  const unusedOverride = overrideEntries.find(
    (entry) => entry.python !== undefined && entry.profile !== detection.profile,
  )
  if (unusedOverride !== undefined) {
    log.info(
      `警告: 検出されたプロファイルは ${detection.profile} のため ${unusedOverride.flag} は使用されません`,
    )
  }

  const selectedOverride = overrideEntries.find(
    (entry) => entry.profile === detection.profile,
  )?.python
  const spec = detection.profile === 'flex' ? ANALYZERS.flex : ANALYZERS.ot2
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
    args: rawArgs,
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
