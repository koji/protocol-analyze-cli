import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

export const DEFAULT_LOCK_TIMEOUT_MS = 10 * 60 * 1000
export const DEFAULT_LOCK_RETRY_MS = 250
const DEFAULT_EMPTY_LOCK_STALE_MS = 30 * 1000

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function newLockToken(): string {
  return crypto.randomBytes(8).toString('hex')
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export async function isLockOwnerAlive(lockPath: string): Promise<boolean> {
  const info = await readLockInfo(lockPath)
  return info !== null && info.pid !== null && isProcessAlive(info.pid)
}

interface LockInfo {
  pid: number | null
  token: string | null
  mtimeMs: number
}

async function readLockInfo(lockPath: string): Promise<LockInfo | null> {
  try {
    const [raw, stat] = await Promise.all([fs.readFile(lockPath, 'utf8'), fs.stat(lockPath)])
    const lines = raw.split('\n')
    const pid = Number.parseInt((lines[0] ?? '').trim(), 10)
    const token = (lines[1] ?? '').trim()
    return {
      pid: Number.isInteger(pid) && pid > 0 ? pid : null,
      token: token.length > 0 ? token : null,
      mtimeMs: stat.mtimeMs,
    }
  } catch {
    return null
  }
}

function isStaleLock(info: LockInfo, now: number, emptyLockStaleMs: number): boolean {
  if (info.pid !== null) return !isProcessAlive(info.pid)
  return now - info.mtimeMs > emptyLockStaleMs
}

function sameLockFile(a: LockInfo, b: LockInfo): boolean {
  return a.pid === b.pid && a.token === b.token && a.mtimeMs === b.mtimeMs
}

async function tryCreateLockFile(filePath: string, token: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await fs.open(filePath, 'wx')
      try {
        await handle.writeFile(`${process.pid}\n${token}\n`)
      } finally {
        await handle.close()
      }
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') return false
      if (code === 'ENOENT' && attempt === 0) {
        await fs.mkdir(path.dirname(filePath), { recursive: true })
        continue
      }
      throw error
    }
  }
  return false
}

async function removeLockFileIfOwner(filePath: string, token: string): Promise<void> {
  const info = await readLockInfo(filePath)
  if (info === null || info.token !== token) return
  await fs.rm(filePath, { force: true })
}

function reclaimClaimPrefix(lockPath: string, observed: LockInfo): string {
  const key = crypto
    .createHash('sha256')
    .update(`${observed.pid ?? ''}\0${observed.token ?? ''}\0${observed.mtimeMs}`)
    .digest('hex')
    .slice(0, 16)
  return `${path.basename(lockPath)}.reclaim-${key}-`
}

interface ReclaimClaim {
  name: string
  path: string
  generation: number
  alive: boolean
}

function parseReclaimGeneration(prefix: string, name: string): number | null {
  if (!name.startsWith(prefix)) return null
  const rest = name.slice(prefix.length)
  if (!/^\d+$/.test(rest)) return null
  const generation = Number.parseInt(rest, 10)
  return generation > 0 ? generation : null
}

async function readReclaimClaims(lockDir: string, prefix: string): Promise<ReclaimClaim[]> {
  let entries: string[]
  try {
    entries = await fs.readdir(lockDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const claims: ReclaimClaim[] = []
  for (const name of entries) {
    const generation = parseReclaimGeneration(prefix, name)
    if (generation === null) continue
    const claimPath = path.join(lockDir, name)
    const info = await readLockInfo(claimPath)
    claims.push({
      name,
      path: claimPath,
      generation,
      alive: info !== null && info.pid !== null && isProcessAlive(info.pid),
    })
  }
  return claims
}

async function createReclaimClaim(
  lockDir: string,
  prefix: string,
): Promise<{ name: string; path: string; generation: number }> {
  for (let attempt = 0; attempt < 64; attempt++) {
    const token = newLockToken()
    const tempPath = path.join(lockDir, `${prefix}tmp-${process.pid}-${token}`)
    try {
      await fs.mkdir(lockDir, { recursive: true })
      await fs.writeFile(tempPath, `${process.pid}\n${token}\n`, { flag: 'wx' })
      const existing = await readReclaimClaims(lockDir, prefix)
      const maxGeneration = existing.reduce((max, claim) => Math.max(max, claim.generation), 0)
      const generation = maxGeneration + 1
      const name = `${prefix}${generation}`
      const claimPath = path.join(lockDir, name)
      try {
        await fs.link(tempPath, claimPath)
        return { name, path: claimPath, generation }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
        throw error
      }
    } finally {
      await fs.rm(tempPath, { force: true })
    }
  }
  throw new Error(`Could not create a lock reclamation claim (${lockDir})`)
}

async function tryReclaimStaleLock(
  lockPath: string,
  observed: LockInfo,
  emptyLockStaleMs: number,
): Promise<boolean> {
  const lockDir = path.dirname(lockPath)
  const prefix = reclaimClaimPrefix(lockPath, observed)
  const mine = await createReclaimClaim(lockDir, prefix)
  try {
    const live = (await readReclaimClaims(lockDir, prefix))
      .filter((claim) => claim.alive)
      .sort((a, b) => a.generation - b.generation)
    const winner = live[0]
    if (winner === undefined || winner.name !== mine.name) return false
    const current = await readLockInfo(lockPath)
    if (current === null) return true
    if (!sameLockFile(current, observed)) return false
    if (!isStaleLock(current, Date.now(), emptyLockStaleMs)) return false
    await fs.rm(lockPath, { force: true })
    return true
  } finally {
    await fs.rm(mine.path, { force: true })
  }
}

export interface AcquireLockOptions {
  timeoutMs: number
  retryMs: number
  emptyLockStaleMs?: number
  onWait?: () => void
}

export async function acquireLock(
  lockPath: string,
  options: AcquireLockOptions,
): Promise<() => Promise<void>> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true })
  const deadline = Date.now() + options.timeoutMs
  const emptyLockStaleMs = options.emptyLockStaleMs ?? DEFAULT_EMPTY_LOCK_STALE_MS
  const token = newLockToken()
  let notified = false
  const wait = async (): Promise<void> => {
    if (Date.now() >= deadline) {
      throw new Error(
        `Could not acquire the environment lock (${lockPath}). Another process may be building the environment.`,
      )
    }
    if (!notified) {
      notified = true
      options.onWait?.()
    }
    await sleep(options.retryMs)
  }

  while (true) {
    if (await tryCreateLockFile(lockPath, token)) {
      return async () => {
        await removeLockFileIfOwner(lockPath, token)
      }
    }
    const owner = await readLockInfo(lockPath)
    if (owner !== null && isStaleLock(owner, Date.now(), emptyLockStaleMs)) {
      if (await tryReclaimStaleLock(lockPath, owner, emptyLockStaleMs)) {
        continue
      }
    }
    await wait()
  }
}
