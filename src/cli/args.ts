import { parseArgs } from 'node:util'

export interface CommonValues {
  help: boolean
  version: boolean
  verbose: boolean
}

export interface AnalyzeValues extends CommonValues {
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
}

export interface EnvValues extends CommonValues {
  profile: string | undefined
  yes: boolean
}

export const DEFAULT_OUTPUT_SENTINEL = '\u0000__protocol_analyze_default_output__'
const OUTPUT_OPTION_NAMES = new Set(['--json-output'])

const COMMON_OPTIONS = {
  help: { type: 'boolean', short: 'h', default: false },
  version: { type: 'boolean', short: 'v', default: false },
  verbose: { type: 'boolean', default: false },
} as const

export const ANALYZE_OPTIONS = {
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

export const ENV_OPTIONS = {
  ...COMMON_OPTIONS,
  profile: { type: 'string' },
  yes: { type: 'boolean', default: false },
} as const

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

export function parseAnalyzeArgs(args: string[]): {
  values: AnalyzeValues
  positionals: string[]
} {
  const { values, positionals } = parseArgs({
    args: normalizeOptionalOutputArgs(args),
    allowPositionals: true,
    options: ANALYZE_OPTIONS,
  })
  return { values: values as AnalyzeValues, positionals }
}

export function parseEnvArgs(args: string[]): { values: EnvValues; positionals: string[] } {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: ENV_OPTIONS,
  })
  return { values: values as EnvValues, positionals }
}
