import fs from 'node:fs/promises'
import { ANALYZERS } from '../analyzers.js'
import type { Logger } from '../logger.js'
import { acquireAnalyzer, validatePythonExecutable } from '../provision.js'
import type { AnalyzerLease } from '../provision.js'
import { runAnalyzer, validateAnalyzerOptions } from '../runAnalyzer.js'
import type { CliOptions, RobotProfile } from '../types.js'
import { DEFAULT_OUTPUT_SENTINEL } from './args.js'
import type { AnalyzeValues } from './args.js'
import { provisionOptions } from './deps.js'
import type { CliDeps } from './deps.js'
import { confirmOverwrites, resolveDefaultOutputs } from './output.js'
import { promptRobotProfile } from './prompts.js'

function parseRobotProfile(value: string): RobotProfile {
  if (value === 'ot2' || value === 'flex') return value
  throw new Error(`--robot-type must be ot2 or flex: ${value}`)
}

function robotTypeForProfile(profile: RobotProfile): string {
  return profile === 'flex' ? 'OT-3 Standard' : 'OT-2 Standard'
}

async function validateInputPaths(inputs: string[]): Promise<void> {
  for (const input of inputs) {
    try {
      await fs.stat(input)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`Input path not found: ${input}`)
      }
      throw error
    }
  }
}

export async function handleAnalyze(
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
