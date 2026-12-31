import fs from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import path from 'node:path'
import { logger as defaultLogger } from '../logger.js'
import type { Logger } from '../logger.js'
import type { AnalyzerSpec, ReadyMarker } from '../types.js'
import { findUv, runCommand } from './command.js'
import type { CommandOptions, CommandRunner } from './command.js'
import { createLease, waitForLeasesToDrain } from './lease.js'
import type { AnalyzerLease } from './lease.js'
import { acquireLock, DEFAULT_LOCK_RETRY_MS, DEFAULT_LOCK_TIMEOUT_MS } from './lock.js'
import { cacheRoot, lockPathForProfile, profileDirName, pythonBinary } from './paths.js'

export async function isExecutableFile(target: string): Promise<boolean> {
  try {
    await fs.access(target, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function readReadyMarker(dir: string): Promise<ReadyMarker | null> {
  try {
    const raw = await fs.readFile(path.join(dir, '.ready.json'), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    const marker = parsed as Record<string, unknown>
    if (
      marker['schemaVersion'] !== 1 ||
      typeof marker['profile'] !== 'string' ||
      typeof marker['python'] !== 'string' ||
      typeof marker['packageName'] !== 'string' ||
      typeof marker['packageVersion'] !== 'string' ||
      typeof marker['createdAt'] !== 'string'
    ) {
      return null
    }
    return marker as unknown as ReadyMarker
  } catch {
    return null
  }
}

export function readyMarkerMatches(marker: ReadyMarker, spec: AnalyzerSpec): boolean {
  return (
    marker.schemaVersion === 1 &&
    marker.profile === spec.profile &&
    marker.python === spec.python &&
    marker.packageName === spec.packageName &&
    marker.packageVersion === spec.version
  )
}

async function writeReadyMarker(dir: string, marker: ReadyMarker): Promise<void> {
  const target = path.join(dir, '.ready.json')
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  await fs.writeFile(tmp, `${JSON.stringify(marker, null, 2)}\n`)
  await fs.rename(tmp, target)
}

export interface EnsureAnalyzerOptions {
  logger?: Logger
  cacheRoot?: string
  runCommand?: CommandRunner
  lockTimeoutMs?: number
  lockRetryMs?: number
  uvPath?: string
  env?: NodeJS.ProcessEnv
}

function commandOptions(options: EnsureAnalyzerOptions): CommandOptions {
  return options.env !== undefined ? { env: options.env } : {}
}

export async function acquireProfileLock(
  spec: AnalyzerSpec,
  options: EnsureAnalyzerOptions,
  log: Logger,
  base: string,
): Promise<() => Promise<void>> {
  const lockPath = lockPathForProfile(base, spec.profile)
  return await acquireLock(lockPath, {
    timeoutMs: options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    retryMs: options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS,
    onWait: () => {
      log.info(
        `[protocol-analyze] Waiting for the ${spec.profile} analyzer build to finish (${lockPath})`,
      )
    },
  })
}

async function ensureEnvironmentLocked(
  spec: AnalyzerSpec,
  options: EnsureAnalyzerOptions,
  log: Logger,
  runner: CommandRunner,
  base: string,
): Promise<string> {
  const dirName = profileDirName(spec)
  const analyzersDir = path.join(base, 'analyzers')
  const finalDir = path.join(analyzersDir, dirName)
  const finalPython = pythonBinary(path.join(finalDir, '.venv'))
  const existing = await readReadyMarker(finalDir)
  if (
    existing != null &&
    readyMarkerMatches(existing, spec) &&
    (await isExecutableFile(finalPython))
  ) {
    log.debug(`Reusing the existing ${spec.profile} environment: ${finalDir}`)
    return finalPython
  }

  const uv = options.uvPath ?? (await findUv(runner, options.env))
  log.info(
    `[protocol-analyze] Building the ${spec.profile} analyzer ` +
      `(${spec.packageName}==${spec.version}, Python ${spec.python})`,
  )
  await fs.mkdir(analyzersDir, { recursive: true })
  const tmpPrefix = `.tmp-${spec.profile}-`
  for (const entry of await fs.readdir(analyzersDir)) {
    if (entry.startsWith(tmpPrefix)) {
      await fs.rm(path.join(analyzersDir, entry), { recursive: true, force: true })
    }
  }
  const tmpDir = await fs.mkdtemp(path.join(analyzersDir, `.tmp-${dirName}-`))
  try {
    const venvDir = path.join(tmpDir, '.venv')
    const python = pythonBinary(venvDir)
    await runner(uv, ['venv', '--python', spec.python, venvDir], commandOptions(options))
    await runner(
      uv,
      ['pip', 'install', '--python', python, `${spec.packageName}==${spec.version}`],
      commandOptions(options),
    )
    const verification = await runner(
      python,
      ['-c', 'import opentrons; print(opentrons.__version__)'],
      commandOptions(options),
    )
    const installedVersion = verification.stdout.trim()
    if (installedVersion !== spec.version) {
      throw new Error(
        `Installed ${spec.packageName} version mismatch: ` +
          `expected ${spec.version}, got ${installedVersion || '(unknown)'}`,
      )
    }
    const marker: ReadyMarker = {
      schemaVersion: 1,
      profile: spec.profile,
      python: spec.python,
      packageName: spec.packageName,
      packageVersion: spec.version,
      createdAt: new Date().toISOString(),
    }
    await writeReadyMarker(tmpDir, marker)
    await waitForLeasesToDrain(base, [spec.profile], {
      timeoutMs: options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
      retryMs: options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS,
      onWait: () => {
        log.info(`[protocol-analyze] Waiting for the ${spec.profile} analyzer to finish`)
      },
    })
    await fs.rm(finalDir, { recursive: true, force: true })
    await fs.rename(tmpDir, finalDir)
    log.info(`[protocol-analyze] Finished building the ${spec.profile} analyzer`)
    return pythonBinary(path.join(finalDir, '.venv'))
  } catch (error) {
    await fs.rm(tmpDir, { recursive: true, force: true })
    throw error
  }
}

export async function ensureAnalyzer(
  spec: AnalyzerSpec,
  options: EnsureAnalyzerOptions = {},
): Promise<string> {
  const log = options.logger ?? defaultLogger
  const runner = options.runCommand ?? runCommand
  const base = options.cacheRoot ?? cacheRoot()
  const release = await acquireProfileLock(spec, options, log, base)
  try {
    return await ensureEnvironmentLocked(spec, options, log, runner, base)
  } finally {
    await release()
  }
}

export async function acquireAnalyzer(
  spec: AnalyzerSpec,
  options: EnsureAnalyzerOptions = {},
): Promise<AnalyzerLease> {
  const log = options.logger ?? defaultLogger
  const runner = options.runCommand ?? runCommand
  const base = options.cacheRoot ?? cacheRoot()
  const release = await acquireProfileLock(spec, options, log, base)
  try {
    const python = await ensureEnvironmentLocked(spec, options, log, runner, base)
    const releaseLease = await createLease(base, spec.profile)
    return { python, release: releaseLease }
  } finally {
    await release()
  }
}
