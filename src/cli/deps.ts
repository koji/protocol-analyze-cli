import type { Logger } from '../logger.js'
import type { RobotProfile } from '../types.js'
import type {
  CleanCacheOptions,
  CommandRunner,
  EnsureAnalyzerOptions,
  ProfileStatusOptions,
} from '../provision.js'
import type { AnalyzerLaunch } from '../runAnalyzer.js'

export interface CliDeps {
  cacheRoot?: string
  runCommand?: CommandRunner
  launchAnalyzer?: (python: string) => AnalyzerLaunch
  promptRobotProfile?: () => Promise<RobotProfile>
  confirmOverwrite?: (filePath: string) => Promise<boolean>
}

export function provisionOptions(deps: CliDeps, log: Logger): EnsureAnalyzerOptions {
  return {
    logger: log,
    ...(deps.cacheRoot !== undefined ? { cacheRoot: deps.cacheRoot } : {}),
    ...(deps.runCommand !== undefined ? { runCommand: deps.runCommand } : {}),
  }
}

export function profileStatusOptions(deps: CliDeps): ProfileStatusOptions {
  return {
    ...(deps.cacheRoot !== undefined ? { cacheRoot: deps.cacheRoot } : {}),
    ...(deps.runCommand !== undefined ? { runCommand: deps.runCommand } : {}),
  }
}

export function cleanCacheOptions(deps: CliDeps): CleanCacheOptions {
  return deps.cacheRoot !== undefined ? { cacheRoot: deps.cacheRoot } : {}
}
