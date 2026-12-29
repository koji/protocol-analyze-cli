import fs from 'node:fs/promises'
import path from 'node:path'
import type { Logger } from '../logger.js'
import type { CliOptions } from '../types.js'
import { DEFAULT_OUTPUT_SENTINEL } from './args.js'
import type { AnalyzeValues } from './args.js'
import type { CliDeps } from './deps.js'
import { promptOverwrite } from './prompts.js'

function deriveOutputPath(inputPath: string, suffix: string): string {
  const parsed = path.parse(inputPath)
  return path.join(parsed.dir, `${parsed.name}${suffix}`)
}

export async function resolveDefaultOutputs(
  positionals: string[],
  values: AnalyzeValues,
): Promise<{ jsonOutput?: string }> {
  const wantsJson = values['json-output'] === DEFAULT_OUTPUT_SENTINEL
  if (!wantsJson) return {}
  if (positionals.length !== 1) {
    throw new Error('--json-output without a value requires exactly one input file')
  }
  const input = positionals[0]!
  const stat = await fs.stat(input)
  if (stat.isDirectory()) {
    throw new Error('Specify a path for --json-output when analyzing a directory')
  }
  return { jsonOutput: deriveOutputPath(input, '.analysis.json') }
}

async function outputFileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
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

export async function confirmOverwrites(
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
