import { constants as fsConstants } from 'node:fs'
import fs from 'node:fs/promises'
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
      reject(new Error(`コマンドを実行できません: ${command} (${error.message})`))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (code === 0) {
        resolve({ stdout, stderr })
        return
      }
      const detail = (stderr.trim() || stdout.trim()).split('\n').slice(-20).join('\n')
      reject(
        new Error(
          `${command} ${args.join(' ')} が失敗しました (exit ${code ?? 'unknown'})` +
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
  } catch {
    throw new Error(
      'uv が見つかりません。https://docs.astral.sh/uv/ からインストールするか、' +
        'PROTOCOL_ANALYZE_UV_PATH で実行パスを指定してください。',
    )
  }
}

const DEFAULT_LOCK_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_LOCK_RETRY_MS = 250
const DEFAULT_EMPTY_LOCK_STALE_MS = 30 * 1000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface LockInfo {
  pid: number | null
  mtimeMs: number
}

async function readLockInfo(lockPath: string): Promise<LockInfo | null> {
  try {
    const [raw, stat] = await Promise.all([fs.readFile(lockPath, 'utf8'), fs.stat(lockPath)])
    const pid = Number.parseInt(raw.trim(), 10)
    return {
      pid: Number.isInteger(pid) && pid > 0 ? pid : null,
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

async function reclaimStaleLock(lockPath: string, observed: LockInfo): Promise<boolean> {
  const stalePath = `${lockPath}.stale-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  try {
    await fs.rename(lockPath, stalePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
  try {
    const current = await readLockInfo(stalePath)
    if (current === null) return true
    const stillStale = current.pid === observed.pid && current.mtimeMs === observed.mtimeMs
    if (stillStale) return true
    try {
      await fs.link(stalePath, lockPath)
    } catch {
      // Another process already holds a fresh lock; leave it in place.
    }
    return false
  } finally {
    await fs.rm(stalePath, { force: true })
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
  let notified = false
  while (true) {
    try {
      const handle = await fs.open(lockPath, 'wx')
      try {
        await handle.writeFile(`${process.pid}\n`)
      } finally {
        await handle.close()
      }
      return async () => {
        await fs.rm(lockPath, { force: true })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }

    const owner = await readLockInfo(lockPath)
    if (owner === null) continue
    const staleByPid = owner.pid !== null && !isProcessAlive(owner.pid)
    const staleByAge = owner.pid === null && Date.now() - owner.mtimeMs > emptyLockStaleMs
    if ((staleByPid || staleByAge) && (await reclaimStaleLock(lockPath, owner))) {
      continue
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `環境構築のロックを取得できませんでした (${lockPath})。別のプロセスが構築中の可能性があります。`,
      )
    }
    if (!notified) {
      notified = true
      options.onWait?.()
    }
    await sleep(options.retryMs)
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

export async function ensureAnalyzer(
  spec: AnalyzerSpec,
  options: EnsureAnalyzerOptions = {},
): Promise<string> {
  const log = options.logger ?? defaultLogger
  const runner = options.runCommand ?? runCommand
  const base = options.cacheRoot ?? cacheRoot()
  const dirName = profileDirName(spec)
  const analyzersDir = path.join(base, 'analyzers')
  const finalDir = path.join(analyzersDir, dirName)
  const lockPath = path.join(base, 'locks', `${dirName}.lock`)

  const release = await acquireLock(lockPath, {
    timeoutMs: options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    retryMs: options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS,
    onWait: () => {
      log.info(
        `[protocol-analyze] ${spec.profile} 用 analyzer の構築完了を待っています (${lockPath})`,
      )
    },
  })
  try {
    const finalPython = pythonBinary(path.join(finalDir, '.venv'))
    const existing = await readReadyMarker(finalDir)
    if (existing != null && readyMarkerMatches(existing, spec) && (await fileExists(finalPython))) {
      log.debug(`既存の ${spec.profile} 環境を再利用します: ${finalDir}`)
      return finalPython
    }

    const uv = options.uvPath ?? (await findUv(runner))
    log.info(
      `[protocol-analyze] ${spec.profile} 用 analyzer を構築しています ` +
        `(${spec.packageName}==${spec.version}, Python ${spec.python})`,
    )
    await fs.mkdir(analyzersDir, { recursive: true })
    const tmpPrefix = `.tmp-${dirName}-`
    for (const entry of await fs.readdir(analyzersDir)) {
      if (entry.startsWith(tmpPrefix)) {
        await fs.rm(path.join(analyzersDir, entry), { recursive: true, force: true })
      }
    }
    const tmpDir = await fs.mkdtemp(path.join(analyzersDir, tmpPrefix))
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
          `インストールされた ${spec.packageName} のバージョンが一致しません: ` +
            `期待 ${spec.version}, 実際 ${installedVersion || '(不明)'}`,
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
      await fs.rm(finalDir, { recursive: true, force: true })
      await fs.rename(tmpDir, finalDir)
      log.info(`[protocol-analyze] ${spec.profile} 用 analyzer の構築が完了しました`)
      return pythonBinary(path.join(finalDir, '.venv'))
    } catch (error) {
      await fs.rm(tmpDir, { recursive: true, force: true })
      throw error
    }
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
}

export async function getProfileStatus(
  spec: AnalyzerSpec,
  options: ProfileStatusOptions = {},
): Promise<ProfileStatus> {
  const base = options.cacheRoot ?? cacheRoot()
  const dir = path.join(base, 'analyzers', profileDirName(spec))
  const pythonPath = pythonBinary(path.join(dir, '.venv'))
  const marker = await readReadyMarker(dir)
  const ready = marker != null && readyMarkerMatches(marker, spec) && (await fileExists(pythonPath))
  if (!ready) {
    return {
      profile: spec.profile,
      dir,
      ready: false,
      pythonPath: null,
      version: null,
      error:
        marker == null
          ? '.ready.json がありません'
          : '環境が不完全です (.ready.json と Python が一致しません)',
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
    return {
      profile: spec.profile,
      dir,
      ready: true,
      pythonPath,
      version: null,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export async function cleanCache(
  target: RobotProfile | 'all',
  options: { cacheRoot?: string } = {},
): Promise<string[]> {
  const base = options.cacheRoot ?? cacheRoot()
  const removed: string[] = []
  if (target === 'all') {
    if (await fileExists(base)) {
      await fs.rm(base, { recursive: true, force: true })
      removed.push(base)
    }
    return removed
  }

  const candidates: string[] = []
  const analyzersDir = path.join(base, 'analyzers')
  const locksDir = path.join(base, 'locks')
  try {
    for (const entry of await fs.readdir(analyzersDir)) {
      if (entry.startsWith(`${target}-`) || entry.startsWith(`.tmp-${target}-`)) {
        candidates.push(path.join(analyzersDir, entry))
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  try {
    for (const entry of await fs.readdir(locksDir)) {
      if (entry.startsWith(`${target}-`)) {
        candidates.push(path.join(locksDir, entry))
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  candidates.sort()
  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      await fs.rm(candidate, { recursive: true, force: true })
      removed.push(candidate)
    }
  }
  return removed
}

export async function validatePythonExecutable(pythonPath: string): Promise<void> {
  try {
    const stat = await fs.stat(pythonPath)
    if (!stat.isFile()) throw new Error('not a file')
    await fs.access(pythonPath, fsConstants.X_OK)
  } catch {
    throw new Error(`指定された Python 実行ファイルが見つからないか実行できません: ${pythonPath}`)
  }
}
