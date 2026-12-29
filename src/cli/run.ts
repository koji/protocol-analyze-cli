import fs from 'node:fs'
import { HELP_TEXT } from '../constants.js'
import { createLogger } from '../logger.js'
import type { Logger } from '../logger.js'
import { parseAnalyzeArgs, parseEnvArgs } from './args.js'
import { handleAnalyze } from './analyze.js'
import type { CliDeps } from './deps.js'
import { handleEnvCommand } from './env.js'

function readPackageVersion(): string {
  try {
    const raw = fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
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
  let command: 'analyze' | 'env' = 'analyze'
  const first = rawArgs[0]
  if (first === 'env' || first === 'analyze') {
    command = first
    rawArgs.shift()
  }

  if (command === 'env') {
    const { values, positionals } = parseEnvArgs(rawArgs)
    if (values.help) {
      process.stdout.write(HELP_TEXT)
      return 0
    }
    if (values.version) {
      process.stdout.write(`${readPackageVersion()}\n`)
      return 0
    }
    const log = logger ?? createLogger({ verbose: values.verbose })
    return await handleEnvCommand(positionals, values, log, deps)
  }

  const { values, positionals } = parseAnalyzeArgs(rawArgs)
  if (values.help) {
    process.stdout.write(HELP_TEXT)
    return 0
  }
  if (values.version) {
    process.stdout.write(`${readPackageVersion()}\n`)
    return 0
  }
  const log = logger ?? createLogger({ verbose: values.verbose })
  return await handleAnalyze(positionals, values, log, deps)
}
