import path from 'node:path'
import { logger as defaultLogger } from '../logger.js'
import type { AnalyzerSpec, RobotProfile } from '../types.js'
import { CommandCancelledError, runCommand } from './command.js'
import type { CommandRunner } from './command.js'
import {
  acquireProfileLock,
  isExecutableFile,
  readReadyMarker,
  readyMarkerMatches,
} from './environment.js'
import { cacheRoot, profileDirName, pythonBinary } from './paths.js'

export interface ProfileStatus {
  profile: RobotProfile
  dir: string
  ready: boolean
  pythonPath: string | null
  version: string | null
  error: string | null
}

export interface ProfileStatusOptions {
  cacheRoot?: string
  runCommand?: CommandRunner
  env?: NodeJS.ProcessEnv
  lockTimeoutMs?: number
  lockRetryMs?: number
}

export async function getProfileStatus(
  spec: AnalyzerSpec,
  options: ProfileStatusOptions = {},
): Promise<ProfileStatus> {
  const base = options.cacheRoot ?? cacheRoot()
  const release = await acquireProfileLock(
    spec,
    {
      ...(options.lockTimeoutMs !== undefined ? { lockTimeoutMs: options.lockTimeoutMs } : {}),
      ...(options.lockRetryMs !== undefined ? { lockRetryMs: options.lockRetryMs } : {}),
    },
    defaultLogger,
    base,
  )
  try {
    const dir = path.join(base, 'analyzers', profileDirName(spec))
    const pythonPath = pythonBinary(path.join(dir, '.venv'))
    const marker = await readReadyMarker(dir)
    const ready =
      marker != null && readyMarkerMatches(marker, spec) && (await isExecutableFile(pythonPath))
    if (!ready) {
      return {
        profile: spec.profile,
        dir,
        ready: false,
        pythonPath: null,
        version: null,
        error:
          marker == null
            ? '.ready.json is missing'
            : 'Environment is incomplete (.ready.json and Python do not match)',
      }
    }
    const runner = options.runCommand ?? runCommand
    try {
      const result = await runner(
        pythonPath,
        ['-c', 'import opentrons; print(opentrons.__version__)'],
        options.env !== undefined ? { env: options.env } : {},
      )
      return {
        profile: spec.profile,
        dir,
        ready: true,
        pythonPath,
        version: result.stdout.trim(),
        error: null,
      }
    } catch (error) {
      if (error instanceof CommandCancelledError) throw error
      return {
        profile: spec.profile,
        dir,
        ready: true,
        pythonPath,
        version: null,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  } finally {
    await release()
  }
}
