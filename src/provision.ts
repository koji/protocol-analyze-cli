import { constants as fsConstants } from 'node:fs'
import fs from 'node:fs/promises'
import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { logger as defaultLogger } from './logger.js'
import type { Logger } from './logger.js'
import type { AnalyzerSpec, ReadyMarker, RobotProfile } from './types.js'

export interface CommandResult {
  stdout: string
  stderr: string
}

export interface CommandOptions {
  env?: NodeJS.ProcessEnv
  cwd?: string
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: CommandOptions,
) => Promise<CommandResult>

export class CommandCancelledError extends Error {
  readonly signal: NodeJS.Signals
  readonly exitCode: number

  constructor(command: string, args: string[], signal: NodeJS.Signals) {
    super(`Command cancelled (${signal}): ${command} ${args.join(' ')}`)
    this.name = 'CommandCancelledError'
    this.signal = signal
    const signals = os.constants.signals as Record<string, number | undefined>
    this.exitCode = 128 + (signals[signal] ?? 0)
  }
}

export const runCommand: CommandRunner = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let receivedSignal: NodeJS.Signals | null = null
    const forwardSignal = (signal: NodeJS.Signals) => {
      receivedSignal = signal
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal)
      }
    }
    const onSigint = () => forwardSignal('SIGINT')
    const onSigterm = () => forwardSignal('SIGTERM')
    process.on('SIGINT', onSigint)
    process.on('SIGTERM', onSigterm)
    const cleanup = () => {
      process.off('SIGINT', onSigint)
      process.off('SIGTERM', onSigterm)
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(`Could not run command: ${command} (${error.message})`))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      if (receivedSignal !== null) {
        reject(new CommandCancelledError(command, args, receivedSignal))
        return
      }
      if (code === 0) {
        resolve({ stdout, stderr })
        return
      }
      const detail = (stderr.trim() || stdout.trim()).split('\n').slice(-20).join('\n')
      reject(
        new Error(
          `${command} ${args.join(' ')} failed (exit ${code ?? 'unknown'})` +
            (detail ? `: ${detail}` : ''),
        ),
      )
    })
  })

export function cacheRoot(): string {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Caches', 'protocol-analyze')
  }
  if (process.platform === 'win32') {
    return path.join(
      process.env['LOCALAPPDATA'] ?? path.join(os.homedir(), 'AppData', 'Local'),
      'protocol-analyze',
      'Cache',
    )
  }
  return path.join(
    process.env['XDG_CACHE_HOME'] ?? path.join(os.homedir(), '.cache'),
    'protocol-analyze',
  )
}

export function profileDirName(spec: AnalyzerSpec): string {
  const platform = `${process.platform}-${process.arch}`
  return `${spec.profile}-${spec.packageName}-${spec.version}-py${spec.python}-${platform}`
}

export function pythonBinary(venvDir: string): string {
  return process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python')
}

export async function findUv(runner: CommandRunner = runCommand): Promise<string> {
  const candidate = process.env['PROTOCOL_ANALYZE_UV_PATH'] ?? 'uv'
  try {
    await runner(candidate, ['--version'])
    return candidate
  } catch (error) {
    if (error instanceof CommandCancelledError) throw error
    throw new Error(
      'uv was not found. Install it from https://docs.astral.sh/uv/ ' +
        'or set PROTOCOL_ANALYZE_UV_PATH to its executable path.',
    )
  }
}

const DEFAULT_LOCK_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_LOCK_RETRY_MS = 250
const DEFAULT_EMPTY_LOCK_STALE_MS = 30 * 1000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function newLockToken(): string {
  return crypto.randomBytes(8).toString('hex')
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

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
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

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

async function readReadyMarker(dir: string): Promise<ReadyMarker | null> {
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

function readyMarkerMatches(marker: ReadyMarker, spec: AnalyzerSpec): boolean {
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

function leaseDirForProfile(base: string, profile: RobotProfile): string {
  return path.join(base, 'leases', profile)
}

function parseLeasePid(name: string): number | null {
  if (!name.endsWith('.lease')) return null
  const stem = name.slice(0, -'.lease'.length)
  const pidPart = stem.split('-', 1)[0] ?? ''
  const pid = Number.parseInt(pidPart, 10)
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

async function createLease(base: string, profile: RobotProfile): Promise<() => Promise<void>> {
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

async function waitForLeasesToDrain(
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

async function acquireProfileLock(
  spec: AnalyzerSpec,
  options: EnsureAnalyzerOptions,
  log: Logger,
  base: string,
): Promise<() => Promise<void>> {
  const lockPath = path.join(base, 'locks', `${spec.profile}.lock`)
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
  if (existing != null && readyMarkerMatches(existing, spec) && (await fileExists(finalPython))) {
    log.debug(`Reusing the existing ${spec.profile} environment: ${finalDir}`)
    return finalPython
  }

  const uv = options.uvPath ?? (await findUv(runner))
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

export interface AnalyzerLease {
  python: string
  release: () => Promise<void>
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
      marker != null && readyMarkerMatches(marker, spec) && (await fileExists(pythonPath))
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

export interface CleanCacheOptions {
  cacheRoot?: string
  logger?: Logger
  lockTimeoutMs?: number
  lockRetryMs?: number
}

const ALL_PROFILES: readonly RobotProfile[] = ['flex', 'ot2']

function lockPathForProfile(base: string, profile: RobotProfile): string {
  return path.join(base, 'locks', `${profile}.lock`)
}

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
        if (
          activeLocks.some(
            (lockPath) => candidate === lockPath || candidate.startsWith(`${lockPath}.reclaim-`),
          )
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

export async function validatePythonExecutable(pythonPath: string): Promise<string> {
  const resolvedPath = path.resolve(pythonPath)
  try {
    const stat = await fs.stat(resolvedPath)
    if (!stat.isFile()) throw new Error('not a file')
    await fs.access(resolvedPath, fsConstants.X_OK)
    return resolvedPath
  } catch {
    throw new Error(
      `The specified Python executable was not found or is not executable: ${pythonPath}`,
    )
  }
}
