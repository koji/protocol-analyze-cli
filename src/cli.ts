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
  cleanCache,
  ensureAnalyzer,
  getProfileStatus,
  validatePythonExecutable,
} from './provision.js'
import { runAnalyzer, validateAnalyzerOptions } from './runAnalyzer.js'
import type { CliOptions, RobotProfile } from './types.js'

interface CliValues {
  'json-output'?: string
  'human-json-output'?: string
  check: boolean
  'rtp-values'?: string
  'rtp-files'?: string
  'log-output'?: string
  'log-level'?: string
  leaks: boolean
  'leaks-debug': boolean
  'robot-type'?: string
  'flex-python'?: string
  'ot2-python'?: string
  profile?: string
  yes: boolean
  verbose: boolean
}

async function handleAnalyze(
  positionals: string[],
  values: CliValues,
  log: Logger,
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

  let python: string
  if (detection.profile === 'flex') {
    if (options.flexPython !== undefined) {
      await validatePythonExecutable(options.flexPython)
      python = options.flexPython
    } else {
      python = await ensureAnalyzer(ANALYZERS.flex, { logger: log })
    }
  } else if (options.ot2Python !== undefined) {
    await validatePythonExecutable(options.ot2Python)
    python = options.ot2Python
  } else {
    python = await ensureAnalyzer(ANALYZERS.ot2, { logger: log })
  }

  return await runAnalyzer(python, options, log)
}

async function handleEnvCommand(
  positionals: string[],
  values: CliValues,
  log: Logger,
): Promise<number> {
  const subcommand = positionals[0]
  if (subcommand === 'setup') {
    for (const spec of [ANALYZERS.flex, ANALYZERS.ot2]) {
      const python = await ensureAnalyzer(spec, { logger: log })
      log.info(`[protocol-analyze] ${spec.profile}: ready (${python})`)
    }
    return 0
  }
  if (subcommand === 'status') {
    for (const spec of [ANALYZERS.flex, ANALYZERS.ot2]) {
      const status = await getProfileStatus(spec)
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
    const removed = await cleanCache(target)
    if (removed.length === 0) {
      process.stdout.write('削除するキャッシュはありません\n')
    } else {
      process.stdout.write(`${removed.join('\n')}\n`)
    }
    return 0
  }
  throw new Error('env サブコマンドを指定してください (setup | status | clean)')
}

export async function runCli(argv: string[], logger?: Logger): Promise<number> {
  const rawArgs = [...argv]
  let command = 'analyze'
  const first = rawArgs[0]
  if (first === 'env' || first === 'analyze') {
    command = first
    rawArgs.shift()
  }

  const { values, positionals } = parseArgs({
    args: rawArgs,
    allowPositionals: true,
    options: {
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
      profile: { type: 'string' },
      yes: { type: 'boolean', default: false },
      verbose: { type: 'boolean', default: false },
    },
  })

  const log = logger ?? createLogger({ verbose: values.verbose })
  if (command === 'env') {
    return await handleEnvCommand(positionals, values, log)
  }
  return await handleAnalyze(positionals, values, log)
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
    process.exitCode = 2
  }
}

if (isDirectRun()) {
  void main()
}
