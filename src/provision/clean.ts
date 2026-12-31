import fs from 'node:fs/promises'
import path from 'node:path'
import { logger as defaultLogger } from '../logger.js'
import type { Logger } from '../logger.js'
import type { RobotProfile } from '../types.js'
import { waitForLeasesToDrain } from './lease.js'
import {
  acquireLock,
  DEFAULT_LOCK_RETRY_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
  isLockOwnerAlive,
} from './lock.js'
import { cacheRoot, leaseDirForProfile, lockPathForProfile } from './paths.js'

export interface CleanCacheOptions {
  cacheRoot?: string
  logger?: Logger
  lockTimeoutMs?: number
  lockRetryMs?: number
}

const ALL_PROFILES: readonly RobotProfile[] = ['flex', 'ot2']

export async function cleanCache(
  target: RobotProfile | 'all',
  options: CleanCacheOptions = {},
): Promise<string[]> {
  const base = options.cacheRoot ?? cacheRoot()
  const log = options.logger ?? defaultLogger
  const profiles = target === 'all' ? ALL_PROFILES : [target]
  const releases: Array<() => Promise<void>> = []
  const removed: string[] = []
  try {
    for (const profile of profiles) {
      const release = await acquireLock(lockPathForProfile(base, profile), {
        timeoutMs: options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
        retryMs: options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS,
        onWait: () => {
          log.info(`[protocol-analyze] Waiting for the ${profile} analyzer to finish`)
        },
      })
      releases.push(release)
    }

    await waitForLeasesToDrain(base, profiles, {
      timeoutMs: options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
      retryMs: options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS,
      onWait: () => {
        log.info('[protocol-analyze] Waiting for running analyzers to finish')
      },
    })

    const analyzersDir = path.join(base, 'analyzers')
    try {
      for (const entry of await fs.readdir(analyzersDir)) {
        const matches =
          target === 'all' || entry.startsWith(`${target}-`) || entry.startsWith(`.tmp-${target}-`)
        if (!matches) continue
        const candidate = path.join(analyzersDir, entry)
        await fs.rm(candidate, { recursive: true, force: true })
        removed.push(candidate)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (target === 'all') {
      try {
        await fs.rmdir(analyzersDir)
      } catch {
        // Keep the directory if it is already gone or not empty.
      }
    }

    const leasesDir = path.join(base, 'leases')
    if (target === 'all') {
      await fs.rm(leasesDir, { recursive: true, force: true })
    } else {
      await fs.rm(leaseDirForProfile(base, target), { recursive: true, force: true })
      try {
        await fs.rmdir(leasesDir)
      } catch {
        // Keep the directory when another profile still has leases.
      }
    }

    const locksDir = path.join(base, 'locks')
    const activeLocks = profiles.map((profile) => lockPathForProfile(base, profile))
    try {
      for (const entry of await fs.readdir(locksDir)) {
        const candidate = path.join(locksDir, entry)
        if (activeLocks.includes(candidate)) continue
        if (
          activeLocks.some(
            (lockPath) =>
              candidate === `${lockPath}.reclaim` || candidate.startsWith(`${lockPath}.reclaim-`),
          ) &&
          (await isLockOwnerAlive(candidate))
        ) {
          continue
        }
        if (
          target !== 'all' &&
          !entry.startsWith(`${target}-`) &&
          entry !== `${target}.lock.reclaim` &&
          !entry.startsWith(`${target}.lock.reclaim-`)
        ) {
          continue
        }
        await fs.rm(candidate, { recursive: true, force: true })
        removed.push(candidate)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }

    removed.sort()
    return removed
  } finally {
    for (const release of [...releases].reverse()) {
      await release()
    }
    try {
      await fs.rmdir(path.join(base, 'locks'))
    } catch {
      // The locks directory is absent or still in use.
    }
    try {
      await fs.rmdir(path.join(base, 'leases'))
    } catch {
      // The leases directory is absent or still in use.
    }
    try {
      await fs.rmdir(base)
    } catch {
      // The cache root is absent or another process started using it again.
    }
  }
}
