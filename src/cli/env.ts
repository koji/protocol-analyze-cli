import { ANALYZERS } from '../analyzers.js'
import type { Logger } from '../logger.js'
import { cleanCache, ensureAnalyzer, getProfileStatus } from '../provision.js'
import type { RobotProfile } from '../types.js'
import type { EnvValues } from './args.js'
import { cleanCacheOptions, profileStatusOptions, provisionOptions } from './deps.js'
import type { CliDeps } from './deps.js'
import { promptCleanCache } from './prompts.js'

async function handleSetup(log: Logger, deps: CliDeps): Promise<number> {
  for (const spec of [ANALYZERS.flex, ANALYZERS.ot2]) {
    const python = await ensureAnalyzer(spec, provisionOptions(deps, log))
    log.info(`[protocol-analyze] ${spec.profile}: ready (${python})`)
  }
  return 0
}

async function handleStatus(deps: CliDeps): Promise<number> {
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

async function handleClean(values: EnvValues, log: Logger, deps: CliDeps): Promise<number> {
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
    if (!(await promptCleanCache(target, process.stdin, process.stderr))) {
      log.info('Cancelled')
      return 0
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

export async function handleEnvCommand(
  positionals: string[],
  values: EnvValues,
  log: Logger,
  deps: CliDeps,
): Promise<number> {
  const subcommand = positionals[0]
  if (positionals.length > 1) {
    const hint = subcommand === 'clean' ? '. Use --profile to select a profile' : ''
    throw new Error(`env ${subcommand ?? ''} does not accept extra positional arguments${hint}`)
  }
  if (subcommand === 'setup' || subcommand === 'status') {
    const cleanOnly = [
      values.profile !== undefined ? '--profile' : undefined,
      values.yes ? '--yes' : undefined,
    ].filter((option) => option !== undefined)
    if (cleanOnly.length > 0) {
      throw new Error(
        `env ${subcommand} does not accept ${cleanOnly.join(', ')} (env clean options)`,
      )
    }
  }
  if (subcommand === 'setup') return await handleSetup(log, deps)
  if (subcommand === 'status') return await handleStatus(deps)
  if (subcommand === 'clean') return await handleClean(values, log, deps)
  throw new Error('Specify an env subcommand (setup | status | clean)')
}
