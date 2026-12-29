import fs from 'node:fs/promises'
import path from 'node:path'
import type { RobotProfile } from '../types.js'
import { isProcessAlive, newLockToken, sleep } from './lock.js'
import { leaseDirForProfile } from './paths.js'

export interface AnalyzerLease {
  python: string
  release: () => Promise<void>
}

function parseLeasePid(name: string): number | null {
  if (!name.endsWith('.lease')) return null
  const stem = name.slice(0, -'.lease'.length)
  const pidPart = stem.split('-', 1)[0] ?? ''
  const pid = Number.parseInt(pidPart, 10)
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

export async function createLease(
  base: string,
  profile: RobotProfile,
): Promise<() => Promise<void>> {
  const dir = leaseDirForProfile(base, profile)
  await fs.mkdir(dir, { recursive: true })
  const token = newLockToken()
  const leasePath = path.join(dir, `${process.pid}-${token}.lease`)
  await fs.writeFile(leasePath, `${process.pid}\n${token}\n`, { flag: 'wx' })
  return async () => {
    await fs.rm(leasePath, { force: true })
  }
}

async function listLiveLeases(base: string, profile: RobotProfile): Promise<string[]> {
  const dir = leaseDirForProfile(base, profile)
  let entries: string[]
  try {
    entries = await fs.readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const live: string[] = []
  for (const name of entries) {
    const pid = parseLeasePid(name)
    if (pid === null) continue
    const leasePath = path.join(dir, name)
    if (!isProcessAlive(pid)) {
      await fs.rm(leasePath, { force: true })
      continue
    }
    live.push(leasePath)
  }
  return live
}

export async function waitForLeasesToDrain(
  base: string,
  profiles: readonly RobotProfile[],
  options: { timeoutMs: number; retryMs: number; onWait?: () => void },
): Promise<void> {
  const deadline = Date.now() + options.timeoutMs
  let notified = false
  while (true) {
    let active = 0
    for (const profile of profiles) {
      active += (await listLiveLeases(base, profile)).length
    }
    if (active === 0) return
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for running analyzers to finish (${profiles.join(', ')}). ` +
          'Try again later.',
      )
    }
    if (!notified) {
      notified = true
      options.onWait?.()
    }
    await sleep(options.retryMs)
  }
}
