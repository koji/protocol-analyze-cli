import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ANALYZERS } from '../src/analyzers.js'
import { createLogger } from '../src/logger.js'
import {
  acquireAnalyzer,
  acquireLock,
  cacheRoot,
  cleanCache,
  CommandCancelledError,
  ensureAnalyzer,
  findUv,
  getProfileStatus,
  profileDirName,
  pythonBinary,
  runCommand,
  validatePythonExecutable,
} from '../src/provision.js'
import type { CommandRunner } from '../src/provision.js'
import type { AnalyzerSpec, ReadyMarker } from '../src/types.js'

const tempDirs: string[] = []
const ot2 = ANALYZERS.ot2

function profileLockPath(cache: string, profile: 'flex' | 'ot2' = 'ot2'): string {
  return path.join(cache, 'locks', `${profile}.lock`)
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'provision-test-'))
  tempDirs.push(dir)
  return dir
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

async function writeExecutable(target: string): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, '#!/bin/sh\nexit 0\n')
  await fs.chmod(target, 0o755)
}

function captureLogger(verbose = false): {
  logger: ReturnType<typeof createLogger>
  output: string[]
} {
  const output: string[] = []
  const logger = createLogger({
    verbose,
    write: (chunk) => {
      output.push(chunk)
    },
  })
  return { logger, output }
}

interface FakeRunnerOptions {
  spec?: AnalyzerSpec
  verifyStdout?: string
  onCommand?: (command: string, args: string[]) => void | Promise<void>
}

function createFakeRunner(options: FakeRunnerOptions = {}): {
  runner: CommandRunner
  calls: Array<{ command: string; args: string[] }>
} {
  const spec = options.spec ?? ot2
  const calls: Array<{ command: string; args: string[] }> = []
  const runner: CommandRunner = async (command, args) => {
    calls.push({ command, args: [...args] })
    await options.onCommand?.(command, args)
    if (command === 'uv' && args[0] === '--version') {
      return { stdout: 'uv 0.1.0\n', stderr: '' }
    }
    if (command === 'uv' && args[0] === 'venv') {
      const venvDir = args[3]
      if (venvDir === undefined) throw new Error('missing venv dir')
      await writeExecutable(pythonBinary(venvDir))
      return { stdout: '', stderr: '' }
    }
    if (command === 'uv' && args[0] === 'pip') {
      return { stdout: 'installed', stderr: '' }
    }
    return { stdout: options.verifyStdout ?? `${spec.version}\n`, stderr: '' }
  }
  return { runner, calls }
}

async function createReadySelector(
  cache: string,
  spec: AnalyzerSpec,
  markerOverrides: Partial<ReadyMarker> = {},
): Promise<{ dir: string; python: string }> {
  const dir = path.join(cache, 'analyzers', profileDirName(spec))
  const python = pythonBinary(path.join(dir, '.venv'))
  await writeExecutable(python)
  const marker: ReadyMarker = {
    schemaVersion: 1,
    profile: spec.profile,
    python: spec.python,
    packageName: spec.packageName,
    packageVersion: spec.version,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...markerOverrides,
  }
  await fs.writeFile(path.join(dir, '.ready.json'), `${JSON.stringify(marker)}\n`)
  return { dir, python }
}

describe('cache roots and paths', () => {
  it('builds platform cache root', () => {
    const expected =
      process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Caches', 'protocol-analyze')
        : process.platform === 'win32'
          ? path.join(
              process.env['LOCALAPPDATA'] ?? path.join(os.homedir(), 'AppData', 'Local'),
              'protocol-analyze',
              'Cache',
            )
          : path.join(
              process.env['XDG_CACHE_HOME'] ?? path.join(os.homedir(), '.cache'),
              'protocol-analyze',
            )
    expect(cacheRoot()).toBe(expected)
  })

  it('names profile directories and python binaries per platform', () => {
    expect(profileDirName(ot2)).toBe(
      `ot2-opentrons-9.0.0-py3.12-${process.platform}-${process.arch}`,
    )
    const venv = '/tmp/venv'
    const expected =
      process.platform === 'win32'
        ? path.join(venv, 'Scripts', 'python.exe')
        : path.join(venv, 'bin', 'python')
    expect(pythonBinary(venv)).toBe(expected)
  })
})

describe('findUv', () => {
  it('uses uv when it is available', async () => {
    const { runner, calls } = createFakeRunner()
    await expect(findUv(runner)).resolves.toBe('uv')
    expect(calls).toEqual([{ command: 'uv', args: ['--version'] }])
  })

  it('uses PROTOCOL_ANALYZE_UV_PATH from the provided environment', async () => {
    const calls: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = []
    const runner: CommandRunner = async (command, args, options) => {
      calls.push({ command, args, ...(options?.env !== undefined ? { env: options.env } : {}) })
      return { stdout: '', stderr: '' }
    }
    const env = { PROTOCOL_ANALYZE_UV_PATH: '/custom/uv' }
    await expect(findUv(runner, env)).resolves.toBe('/custom/uv')
    expect(calls).toEqual([{ command: '/custom/uv', args: ['--version'], env }])
  })

  it('explains how to install uv when it is missing', async () => {
    const runner: CommandRunner = async () => {
      throw new Error('ENOENT')
    }
    await expect(findUv(runner)).rejects.toThrow(/https:\/\/docs\.astral\.sh\/uv\//)
    await expect(findUv(runner)).rejects.toThrow(/PROTOCOL_ANALYZE_UV_PATH/)
  })
})

describe('acquireLock', () => {
  it('releases only the lock it owns', async () => {
    const dir = await makeTempDir()
    const lockPath = path.join(dir, 'test.lock')
    const release = await acquireLock(lockPath, { timeoutMs: 1000, retryMs: 5 })
    expect((await fs.readFile(lockPath, 'utf8')).split('\n')[0]).toBe(String(process.pid))
    await fs.writeFile(lockPath, `${process.pid}\nother-token\n`)

    await release()

    expect(await exists(lockPath)).toBe(true)
  })

  it('recreates the lock directory and retries when cleanup removes it while waiting', async () => {
    const dir = await makeTempDir()
    const lockPath = path.join(dir, 'locks', 'ot2.lock')
    await fs.mkdir(path.dirname(lockPath), { recursive: true })
    await fs.writeFile(lockPath, `${process.pid}\nlive-token\n`)
    let markWaited: (() => void) | undefined
    const waited = new Promise<void>((resolve) => {
      markWaited = resolve
    })

    const pending = acquireLock(lockPath, {
      timeoutMs: 1000,
      retryMs: 5,
      onWait: () => markWaited?.(),
    })
    await waited
    await fs.rm(path.dirname(lockPath), { recursive: true, force: true })

    const release = await pending
    expect(await exists(lockPath)).toBe(true)
    await release()
    expect(await exists(lockPath)).toBe(false)
  })

  it('allows only one holder when many callers race to reclaim a stale lock', async () => {
    const dir = await makeTempDir()
    const lockPath = path.join(dir, 'locks', 'ot2.lock')
    await fs.mkdir(path.dirname(lockPath), { recursive: true })
    await fs.writeFile(lockPath, '2147483647\n')
    let active = 0
    let maxActive = 0

    const contenders = Array.from({ length: 5 }, async () => {
      const release = await acquireLock(lockPath, {
        timeoutMs: 2000,
        retryMs: 5,
      })
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active--
      await release()
    })

    await Promise.all(contenders)
    expect(maxActive).toBe(1)
  })
})

describe('ensureAnalyzer', () => {
  it('reuses a valid cached environment without running commands', async () => {
    const cache = await makeTempDir()
    const { python } = await createReadySelector(cache, ot2)
    const { runner, calls } = createFakeRunner()
    const { logger, output } = captureLogger(true)

    const result = await ensureAnalyzer(ot2, {
      cacheRoot: cache,
      runCommand: runner,
      logger,
    })

    expect(result).toBe(python)
    expect(calls).toEqual([])
    expect(output.join('')).toContain('Reusing the existing ot2 environment')
    expect(await exists(profileLockPath(cache))).toBe(false)
  })

  it('builds the environment on first run and writes the ready marker', async () => {
    const cache = await makeTempDir()
    const { runner, calls } = createFakeRunner()
    const { logger, output } = captureLogger()

    const result = await ensureAnalyzer(ot2, {
      cacheRoot: cache,
      runCommand: runner,
      logger,
    })

    const finalDir = path.join(cache, 'analyzers', profileDirName(ot2))
    const expectedPython = pythonBinary(path.join(finalDir, '.venv'))
    expect(result).toBe(expectedPython)
    expect(await exists(expectedPython)).toBe(true)
    const venvCall = calls.find((call) => call.command === 'uv' && call.args[0] === 'venv')
    const tmpVenvDir = venvCall?.args[3]
    expect(tmpVenvDir).toBeDefined()
    expect(path.basename(tmpVenvDir!)).toBe('.venv')
    expect(venvCall?.args).toEqual(['venv', '--python', '3.12', tmpVenvDir])
    const pipCall = calls.find((call) => call.command === 'uv' && call.args[0] === 'pip')
    expect(pipCall?.args).toEqual([
      'pip',
      'install',
      '--python',
      pythonBinary(tmpVenvDir!),
      'opentrons==9.0.0',
    ])
    expect(
      calls.find((call) => call.command === pythonBinary(tmpVenvDir!) && call.args[0] === '-c'),
    ).toEqual({
      command: pythonBinary(tmpVenvDir!),
      args: ['-c', 'import opentrons; print(opentrons.__version__)'],
    })
    expect(calls.some((call) => call.command === 'uv' && call.args[0] === '--version')).toBe(true)

    const marker = JSON.parse(
      await fs.readFile(path.join(finalDir, '.ready.json'), 'utf8'),
    ) as ReadyMarker
    expect(marker).toMatchObject({
      schemaVersion: 1,
      profile: 'ot2',
      python: '3.12',
      packageName: 'opentrons',
      packageVersion: '9.0.0',
    })
    expect(Number.isNaN(Date.parse(marker.createdAt))).toBe(false)

    expect(await fs.readdir(path.join(cache, 'analyzers'))).toEqual([profileDirName(ot2)])
    expect(await exists(profileLockPath(cache))).toBe(false)
    expect(output.join('')).toContain('Building the ot2 analyzer')
    expect(output.join('')).toContain('Finished building the ot2 analyzer')
  })

  it('cleans up a partial build after a failure and rebuilds next time', async () => {
    const cache = await makeTempDir()
    const { runner, calls } = createFakeRunner({
      onCommand(command, args) {
        if (command === 'uv' && args[0] === 'pip') throw new Error('pip failed')
      },
    })

    await expect(
      ensureAnalyzer(ot2, {
        cacheRoot: cache,
        runCommand: runner,
        logger: createLogger({ write: () => {} }),
      }),
    ).rejects.toThrow(/pip failed/)

    expect(await fs.readdir(path.join(cache, 'analyzers'))).toEqual([])
    expect(await exists(profileLockPath(cache))).toBe(false)

    const second = createFakeRunner()
    const result = await ensureAnalyzer(ot2, {
      cacheRoot: cache,
      runCommand: second.runner,
      logger: createLogger({ write: () => {} }),
    })
    expect(result).toBe(pythonBinary(path.join(cache, 'analyzers', profileDirName(ot2), '.venv')))
    expect(calls.length).toBeGreaterThan(0)
    expect(second.calls.some((call) => call.args[0] === 'venv')).toBe(true)
  })

  it('rejects a build whose installed version does not match the manifest', async () => {
    const cache = await makeTempDir()
    const { runner } = createFakeRunner({ verifyStdout: '0.0.0\n' })

    await expect(
      ensureAnalyzer(ot2, {
        cacheRoot: cache,
        runCommand: runner,
        logger: createLogger({ write: () => {} }),
      }),
    ).rejects.toThrow(/version mismatch/)

    expect(await fs.readdir(path.join(cache, 'analyzers'))).toEqual([])
    expect(await exists(profileLockPath(cache))).toBe(false)
  })

  it('rebuilds when the ready marker does not match the manifest', async () => {
    const cache = await makeTempDir()
    await createReadySelector(cache, ot2, { packageVersion: '1.0.0' })
    const { runner, calls } = createFakeRunner()

    const result = await ensureAnalyzer(ot2, {
      cacheRoot: cache,
      runCommand: runner,
      logger: createLogger({ write: () => {} }),
    })

    expect(calls.some((call) => call.args[0] === 'venv')).toBe(true)
    const marker = JSON.parse(
      await fs.readFile(path.join(cache, 'analyzers', profileDirName(ot2), '.ready.json'), 'utf8'),
    ) as ReadyMarker
    expect(marker.packageVersion).toBe('9.0.0')
    expect(result).toBe(pythonBinary(path.join(cache, 'analyzers', profileDirName(ot2), '.venv')))
  })

  it('times out while another process holds the lock', async () => {
    const cache = await makeTempDir()
    const lockPath = profileLockPath(cache)
    await fs.mkdir(path.dirname(lockPath), { recursive: true })
    await fs.writeFile(lockPath, `${process.pid}\n`)
    const { runner, calls } = createFakeRunner()

    await expect(
      ensureAnalyzer(ot2, {
        cacheRoot: cache,
        runCommand: runner,
        lockTimeoutMs: 30,
        lockRetryMs: 5,
        logger: createLogger({ write: () => {} }),
      }),
    ).rejects.toThrow(/Could not acquire the environment lock/)
    expect(calls).toEqual([])
  })

  it('recovers a stale lock left by a dead process', async () => {
    const cache = await makeTempDir()
    const lockPath = profileLockPath(cache)
    await fs.mkdir(path.dirname(lockPath), { recursive: true })
    await fs.writeFile(lockPath, '2147483647\n')
    const { runner } = createFakeRunner()

    const result = await ensureAnalyzer(ot2, {
      cacheRoot: cache,
      runCommand: runner,
      logger: createLogger({ write: () => {} }),
    })

    expect(result).toBe(pythonBinary(path.join(cache, 'analyzers', profileDirName(ot2), '.venv')))
    expect(await exists(lockPath)).toBe(false)
  })

  it('removes stale temporary build directories for the same profile and keeps other profiles', async () => {
    const cache = await makeTempDir()
    const analyzersDir = path.join(cache, 'analyzers')
    const dirName = profileDirName(ot2)
    const staleSameVersion = `.tmp-${dirName}-stale`
    const otherVersion = '.tmp-ot2-opentrons-8.0.0-py3.12-old'
    await fs.mkdir(path.join(analyzersDir, staleSameVersion), { recursive: true })
    await fs.mkdir(path.join(analyzersDir, otherVersion), { recursive: true })
    await fs.mkdir(path.join(analyzersDir, '.tmp-flex-keep'), { recursive: true })
    const { runner } = createFakeRunner()

    await ensureAnalyzer(ot2, {
      cacheRoot: cache,
      runCommand: runner,
      logger: createLogger({ write: () => {} }),
    })

    const entries = await fs.readdir(analyzersDir)
    expect(entries).toEqual(expect.arrayContaining([dirName, '.tmp-flex-keep']))
    expect(entries).not.toContain(staleSameVersion)
    expect(entries).not.toContain(otherVersion)
  })

  it('reclaims an empty lock file once it is stale', async () => {
    const cache = await makeTempDir()
    const lockPath = profileLockPath(cache)
    await fs.mkdir(path.dirname(lockPath), { recursive: true })
    await fs.writeFile(lockPath, '')
    const old = new Date(Date.now() - 60_000)
    await fs.utimes(lockPath, old, old)
    const { runner } = createFakeRunner()

    const result = await ensureAnalyzer(ot2, {
      cacheRoot: cache,
      runCommand: runner,
      logger: createLogger({ write: () => {} }),
    })

    expect(result).toBe(pythonBinary(path.join(cache, 'analyzers', profileDirName(ot2), '.venv')))
    expect(await exists(lockPath)).toBe(false)
  })

  it('waits while a freshly created lock has no pid yet and reports the wait once', async () => {
    const cache = await makeTempDir()
    const lockPath = profileLockPath(cache)
    await fs.mkdir(path.dirname(lockPath), { recursive: true })
    await fs.writeFile(lockPath, '')
    const { runner, calls } = createFakeRunner()
    const { logger, output } = captureLogger()

    await expect(
      ensureAnalyzer(ot2, {
        cacheRoot: cache,
        runCommand: runner,
        lockTimeoutMs: 40,
        lockRetryMs: 5,
        logger,
      }),
    ).rejects.toThrow(/Could not acquire the environment lock/)

    expect(calls).toEqual([])
    expect(output.join('')).toContain('Waiting for the ot2 analyzer build to finish')
  })

  it('reclaims a lock path that cannot be read without hanging forever', async () => {
    const cache = await makeTempDir()
    const lockPath = profileLockPath(cache)
    await fs.mkdir(lockPath, { recursive: true })
    const { runner, calls } = createFakeRunner()

    await expect(
      ensureAnalyzer(ot2, {
        cacheRoot: cache,
        runCommand: runner,
        lockTimeoutMs: 40,
        lockRetryMs: 5,
        logger: createLogger({ write: () => {} }),
      }),
    ).rejects.toThrow(/Could not acquire the environment lock/)
    expect(calls).toEqual([])
  })

  it('serializes builds when concurrent processes race to reclaim a stale lock', async () => {
    const cache = await makeTempDir()
    const lockPath = profileLockPath(cache)
    await fs.mkdir(path.dirname(lockPath), { recursive: true })
    await fs.writeFile(lockPath, '2147483647\n')
    const { runner, calls } = createFakeRunner({
      async onCommand(command, args) {
        if (command === 'uv' && args[0] === 'pip') {
          await new Promise((resolve) => setTimeout(resolve, 30))
        }
      },
    })
    const logger = createLogger({ write: () => {} })
    const options = {
      cacheRoot: cache,
      runCommand: runner,
      lockTimeoutMs: 2000,
      lockRetryMs: 5,
      logger,
    }

    const [first, second] = await Promise.all([
      ensureAnalyzer(ot2, options),
      ensureAnalyzer(ot2, options),
    ])

    expect(first).toBe(second)
    expect(calls.filter((call) => call.command === 'uv' && call.args[0] === 'venv')).toHaveLength(1)
  })

  it('serializes concurrent builds so only one environment is created', async () => {
    const cache = await makeTempDir()
    const { runner, calls } = createFakeRunner({
      async onCommand(command, args) {
        if (command === 'uv' && args[0] === 'pip') {
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
      },
    })
    const logger = createLogger({ write: () => {} })

    const [first, second] = await Promise.all([
      ensureAnalyzer(ot2, {
        cacheRoot: cache,
        runCommand: runner,
        lockTimeoutMs: 2000,
        lockRetryMs: 5,
        logger,
      }),
      ensureAnalyzer(ot2, {
        cacheRoot: cache,
        runCommand: runner,
        lockTimeoutMs: 2000,
        lockRetryMs: 5,
        logger,
      }),
    ])

    expect(first).toBe(second)
    expect(calls.filter((call) => call.args[0] === 'venv')).toHaveLength(1)
    expect(calls.filter((call) => call.args[0] === 'pip')).toHaveLength(1)
  })

  it('always releases the lock when the build fails', async () => {
    const cache = await makeTempDir()
    const runner: CommandRunner = async (command, args) => {
      if (command === 'uv' && args[0] === '--version') return { stdout: 'uv\n', stderr: '' }
      throw new Error('boom')
    }
    await expect(
      ensureAnalyzer(ot2, {
        cacheRoot: cache,
        runCommand: runner,
        logger: createLogger({ write: () => {} }),
      }),
    ).rejects.toThrow(/boom/)
    expect(await exists(profileLockPath(cache))).toBe(false)
  })
})

describe('acquireAnalyzer', () => {
  const silentLogger = () => createLogger({ write: () => {} })

  it('creates an in-use lease and removes it on release', async () => {
    const cache = await makeTempDir()
    const { python } = await createReadySelector(cache, ot2)
    const lease = await acquireAnalyzer(ot2, { cacheRoot: cache, logger: silentLogger() })

    expect(lease.python).toBe(python)
    const leaseDir = path.join(cache, 'leases', 'ot2')
    expect((await fs.readdir(leaseDir)).filter((name) => name.endsWith('.lease'))).toHaveLength(1)

    await lease.release()
    expect((await fs.readdir(leaseDir)).filter((name) => name.endsWith('.lease'))).toEqual([])
  })

  it('waits for active leases before cleaning the environment', async () => {
    const cache = await makeTempDir()
    await createReadySelector(cache, ot2)
    const envDir = path.join(cache, 'analyzers', profileDirName(ot2))
    const lease = await acquireAnalyzer(ot2, { cacheRoot: cache, logger: silentLogger() })
    let cleaned = false
    const cleanPromise = cleanCache('ot2', {
      cacheRoot: cache,
      lockTimeoutMs: 2000,
      lockRetryMs: 5,
      logger: silentLogger(),
    }).then((removed) => {
      cleaned = true
      return removed
    })

    const lockDeadline = Date.now() + 1000
    while (!(await exists(profileLockPath(cache))) && Date.now() < lockDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(cleaned).toBe(false)
    expect(await exists(envDir)).toBe(true)

    await lease.release()
    const removed = await cleanPromise
    expect(removed).toContain(envDir)
    expect(await exists(envDir)).toBe(false)
  })

  it('fails cleanup without deleting the environment when a lease stays active', async () => {
    const cache = await makeTempDir()
    await createReadySelector(cache, ot2)
    const envDir = path.join(cache, 'analyzers', profileDirName(ot2))
    const lease = await acquireAnalyzer(ot2, { cacheRoot: cache, logger: silentLogger() })

    await expect(
      cleanCache('ot2', {
        cacheRoot: cache,
        lockTimeoutMs: 40,
        lockRetryMs: 5,
        logger: silentLogger(),
      }),
    ).rejects.toThrow(/Timed out waiting for running analyzers to finish/)

    expect(await exists(envDir)).toBe(true)
    await lease.release()
  })

  it('removes dead lease files and cleans the environment', async () => {
    const cache = await makeTempDir()
    await createReadySelector(cache, ot2)
    const envDir = path.join(cache, 'analyzers', profileDirName(ot2))
    const leaseDir = path.join(cache, 'leases', 'ot2')
    await fs.mkdir(leaseDir, { recursive: true })
    const deadLease = path.join(leaseDir, '2147483647-dead.lease')
    await fs.writeFile(deadLease, '2147483647\ndead\n')

    const removed = await cleanCache('ot2', { cacheRoot: cache, logger: silentLogger() })

    expect(removed).toContain(envDir)
    expect(await exists(envDir)).toBe(false)
    expect(await exists(deadLease)).toBe(false)
  })
})

describe('getProfileStatus', () => {
  it('reports a missing environment', async () => {
    const cache = await makeTempDir()
    const status = await getProfileStatus(ot2, { cacheRoot: cache })
    expect(status).toMatchObject({
      profile: 'ot2',
      ready: false,
      pythonPath: null,
      version: null,
    })
    expect(status.error).toContain('.ready.json')
  })

  it('reports a ready environment with the python check result', async () => {
    const cache = await makeTempDir()
    const { python } = await createReadySelector(cache, ot2)
    const status = await getProfileStatus(ot2, {
      cacheRoot: cache,
      runCommand: async () => ({ stdout: '9.0.0\n', stderr: '' }),
    })
    expect(status).toMatchObject({
      profile: 'ot2',
      ready: true,
      pythonPath: python,
      version: '9.0.0',
      error: null,
    })
  })

  it('reports a python check failure without hiding the marker state', async () => {
    const cache = await makeTempDir()
    const { python } = await createReadySelector(cache, ot2)
    const status = await getProfileStatus(ot2, {
      cacheRoot: cache,
      runCommand: async () => {
        throw new Error('broken interpreter')
      },
    })
    expect(status).toMatchObject({
      profile: 'ot2',
      ready: true,
      pythonPath: python,
      version: null,
    })
    expect(status.error).toContain('broken interpreter')
  })

  it('treats a mismatched marker as incomplete', async () => {
    const cache = await makeTempDir()
    await createReadySelector(cache, ot2, { python: '3.11' })
    const status = await getProfileStatus(ot2, { cacheRoot: cache })
    expect(status.ready).toBe(false)
    expect(status.error).toContain('incomplete')
  })

  it('holds the profile lock during the probe so cleanup waits', async () => {
    const cache = await makeTempDir()
    const envDir = path.join(cache, 'analyzers', profileDirName(ot2))
    await createReadySelector(cache, ot2)
    let startedResolve = () => {}
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve
    })
    let probeResolve = () => {}
    const probeGate = new Promise<void>((resolve) => {
      probeResolve = resolve
    })

    const statusPromise = getProfileStatus(ot2, {
      cacheRoot: cache,
      runCommand: async () => {
        startedResolve()
        await probeGate
        return { stdout: '9.0.0\n', stderr: '' }
      },
    })
    await started

    let cleaned = false
    const cleanPromise = cleanCache('ot2', {
      cacheRoot: cache,
      lockTimeoutMs: 2000,
      lockRetryMs: 5,
      logger: createLogger({ write: () => {} }),
    }).then((removed) => {
      cleaned = true
      return removed
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(cleaned).toBe(false)
    expect(await exists(envDir)).toBe(true)

    probeResolve()
    const status = await statusPromise
    expect(status).toMatchObject({ ready: true, version: '9.0.0' })
    const removed = await cleanPromise
    expect(removed).toContain(envDir)
    expect(await exists(envDir)).toBe(false)
  })
})

describe('cleanCache', () => {
  it('removes only the selected profile, including older versions and temp dirs', async () => {
    const cache = await makeTempDir()
    const ot2Dir = path.join(cache, 'analyzers', profileDirName(ot2))
    const oldOt2Dir = path.join(cache, 'analyzers', 'ot2-opentrons-8.0.0-py3.12-old')
    const tmpOt2Dir = path.join(cache, 'analyzers', '.tmp-ot2-opentrons-8.0.0-py3.12-old')
    const flexDir = path.join(cache, 'analyzers', profileDirName(ANALYZERS.flex))
    const tmpFlexDir = path.join(cache, 'analyzers', '.tmp-flex-keep')
    const lockDir = path.join(cache, 'locks')
    await fs.mkdir(ot2Dir, { recursive: true })
    await fs.mkdir(oldOt2Dir, { recursive: true })
    await fs.mkdir(tmpOt2Dir, { recursive: true })
    await fs.mkdir(flexDir, { recursive: true })
    await fs.mkdir(tmpFlexDir, { recursive: true })
    await fs.mkdir(lockDir, { recursive: true })
    const legacyLock = path.join(lockDir, `${profileDirName(ot2)}.lock`)
    await fs.writeFile(legacyLock, 'x')
    const staleLockTemp = path.join(lockDir, `${profileDirName(ot2)}.lock.stale-1`)
    await fs.writeFile(staleLockTemp, 'x')
    const flexLegacyLock = path.join(lockDir, `${profileDirName(ANALYZERS.flex)}.lock`)
    await fs.writeFile(flexLegacyLock, 'x')

    const removed = await cleanCache('ot2', { cacheRoot: cache })
    expect(removed).toEqual([tmpOt2Dir, oldOt2Dir, ot2Dir, legacyLock, staleLockTemp])
    expect(await exists(ot2Dir)).toBe(false)
    expect(await exists(oldOt2Dir)).toBe(false)
    expect(await exists(tmpOt2Dir)).toBe(false)
    expect(await exists(profileLockPath(cache, 'ot2'))).toBe(false)
    expect(await exists(flexDir)).toBe(true)
    expect(await exists(tmpFlexDir)).toBe(true)
    expect(await exists(flexLegacyLock)).toBe(true)
  })

  it('removes the whole cache root when asked for all', async () => {
    const cache = await makeTempDir()
    const ot2Dir = path.join(cache, 'analyzers', profileDirName(ot2))
    await fs.mkdir(ot2Dir, { recursive: true })
    const removed = await cleanCache('all', { cacheRoot: cache })
    expect(removed).toEqual([ot2Dir])
    expect(await exists(cache)).toBe(false)
  })

  it('removes stale reclaim claims but keeps live ones', async () => {
    const cache = await makeTempDir()
    const lockDir = path.join(cache, 'locks')
    await fs.mkdir(lockDir, { recursive: true })
    const lockPath = profileLockPath(cache)
    const staleClaim = `${lockPath}.reclaim-dead-1`
    const liveClaim = `${lockPath}.reclaim-live-1`
    await fs.writeFile(staleClaim, '2147483647\ndead\n')
    await fs.writeFile(liveClaim, `${process.pid}\nlive\n`)

    const removed = await cleanCache('all', { cacheRoot: cache })

    expect(removed).toEqual([staleClaim])
    expect(await exists(staleClaim)).toBe(false)
    expect(await exists(liveClaim)).toBe(true)
  })

  it('rejects without deleting while a builder holds the profile lock', async () => {
    const cache = await makeTempDir()
    const ot2Dir = path.join(cache, 'analyzers', profileDirName(ot2))
    await fs.mkdir(ot2Dir, { recursive: true })
    const lockPath = profileLockPath(cache)
    await fs.mkdir(path.dirname(lockPath), { recursive: true })
    await fs.writeFile(lockPath, `${process.pid}\ntest-token\n`)

    await expect(
      cleanCache('ot2', {
        cacheRoot: cache,
        lockTimeoutMs: 40,
        lockRetryMs: 5,
        logger: createLogger({ write: () => {} }),
      }),
    ).rejects.toThrow(/Could not acquire the environment lock/)
    expect(await exists(ot2Dir)).toBe(true)
    expect(await exists(lockPath)).toBe(true)
  })

  it('serializes cleanup after an active build completes', async () => {
    const cache = await makeTempDir()
    const { runner } = createFakeRunner({
      async onCommand(command, args) {
        if (command === 'uv' && args[0] === 'pip') {
          await new Promise((resolve) => setTimeout(resolve, 60))
        }
      },
    })
    const logger = createLogger({ write: () => {} })
    const build = ensureAnalyzer(ot2, { cacheRoot: cache, runCommand: runner, logger })
    const lockPath = profileLockPath(cache)
    const lockDeadline = Date.now() + 1000
    while (!(await exists(lockPath)) && Date.now() < lockDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }

    const rebuildClean = cleanCache('ot2', {
      cacheRoot: cache,
      lockTimeoutMs: 2000,
      lockRetryMs: 5,
      logger,
    })
    const [built] = await Promise.all([build, rebuildClean])

    expect(built).toBe(pythonBinary(path.join(cache, 'analyzers', profileDirName(ot2), '.venv')))
    expect(await exists(path.join(cache, 'analyzers', profileDirName(ot2)))).toBe(false)
  })
})

describe('validatePythonExecutable', () => {
  it('accepts an executable file and rejects missing or non-executable paths', async () => {
    const dir = await makeTempDir()
    const executable = path.join(dir, 'python')
    await writeExecutable(executable)
    await expect(validatePythonExecutable(executable)).resolves.toBe(path.resolve(executable))
    const relative = path.relative(process.cwd(), executable)
    await expect(validatePythonExecutable(relative)).resolves.toBe(path.resolve(executable))
    await expect(validatePythonExecutable(path.join(dir, 'missing'))).rejects.toThrow(
      /not found or is not executable/,
    )
    await expect(validatePythonExecutable(dir)).rejects.toThrow(/not found or is not executable/)
  })

  it.skipIf(process.platform === 'win32')('rejects a non-executable file', async () => {
    const dir = await makeTempDir()
    const plain = path.join(dir, 'plain')
    await fs.writeFile(plain, '#!/bin/sh\n')
    await fs.chmod(plain, 0o644)
    await expect(validatePythonExecutable(plain)).rejects.toThrow(/not found or is not executable/)
  })

  it.skipIf(process.platform === 'win32')(
    'returns the absolute symlink path without resolving its target',
    async () => {
      const dir = await makeTempDir()
      const target = path.join(dir, 'python-target')
      await writeExecutable(target)
      const link = path.join(dir, 'python-link')
      await fs.symlink(target, link)
      const relativeLink = path.relative(process.cwd(), link)
      await expect(validatePythonExecutable(relativeLink)).resolves.toBe(path.resolve(link))
    },
  )
})

describe('runCommand', () => {
  it('captures stdout on success', async () => {
    const result = await runCommand(process.execPath, ['-e', "console.log('hello')"])
    expect(result.stdout.trim()).toBe('hello')
    expect(result.stderr).toBe('')
  })

  it('rejects with exit code and stderr detail on failure', async () => {
    await expect(
      runCommand(process.execPath, ['-e', "console.error('bad'); process.exit(3)"]),
    ).rejects.toThrow(/exit 3[\s\S]*bad/)
  })

  it('rejects when the executable is missing', async () => {
    await expect(runCommand('/definitely/missing-command', [])).rejects.toThrow(
      /Could not run command/,
    )
  })

  it.skipIf(process.platform === 'win32')(
    'reports 128 + signal when the child is killed',
    async () => {
      await expect(
        runCommand(process.execPath, ['-e', 'process.kill(process.pid, "SIGTERM")']),
      ).rejects.toThrow(/exit 143, SIGTERM/)
    },
  )

  it.skipIf(process.platform === 'win32')(
    'forwards SIGTERM to the child, waits for it, and rejects',
    async () => {
      const dir = await makeTempDir()
      const started = path.join(dir, 'started')
      const exited = path.join(dir, 'exited')
      const script = `
const fs = require('node:fs')
process.on('SIGTERM', () => {
  setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(exited)}, '1')
    process.exit(0)
  }, 40)
})
fs.writeFileSync(${JSON.stringify(started)}, '1')
setInterval(() => {}, 1000)
`
      const previous = process.listeners('SIGTERM')
      for (const listener of previous) process.off('SIGTERM', listener)
      try {
        const pending = runCommand(process.execPath, ['-e', script])
        const settled = pending.then(
          () => null,
          (error: unknown) => error,
        )
        const deadline = Date.now() + 2000
        while (!(await exists(started)) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
        expect(await exists(started)).toBe(true)

        process.emit('SIGTERM', 'SIGTERM')
        const error = await settled
        expect(error).toBeInstanceOf(CommandCancelledError)
        expect((error as CommandCancelledError).signal).toBe('SIGTERM')
        expect((error as CommandCancelledError).exitCode).toBe(143)
        expect(await exists(exited)).toBe(true)
      } finally {
        for (const listener of previous) process.on('SIGTERM', listener)
      }
    },
  )

  it.skipIf(process.platform === 'win32')(
    'cleans temporary files and releases the lock when SIGTERM arrives during installation',
    async () => {
      const dir = await makeTempDir()
      const cache = path.join(dir, 'cache')
      const started = path.join(dir, 'pip-started')
      const exited = path.join(dir, 'pip-exited')
      const fakeUv = path.join(dir, 'fake-uv')
      const source = `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args[0] === 'venv') process.exit(0)
if (args[0] !== 'pip') process.exit(0)
process.on('SIGTERM', () => {
  setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(exited)}, '1')
    process.exit(0)
  }, 40)
})
fs.writeFileSync(${JSON.stringify(started)}, '1')
setInterval(() => {}, 1000)
`
      await fs.writeFile(fakeUv, source)
      await fs.chmod(fakeUv, 0o755)
      const previous = process.listeners('SIGTERM')
      for (const listener of previous) process.off('SIGTERM', listener)
      try {
        const pending = ensureAnalyzer(ot2, {
          cacheRoot: cache,
          uvPath: fakeUv,
          logger: createLogger({ write: () => {} }),
        })
        const settled = pending.then(
          () => null,
          (error: unknown) => error,
        )
        const deadline = Date.now() + 2000
        while (!(await exists(started)) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
        expect(await exists(started)).toBe(true)

        process.emit('SIGTERM', 'SIGTERM')
        const error = await settled
        expect(error).toBeInstanceOf(CommandCancelledError)
        expect(await exists(exited)).toBe(true)
        expect(await fs.readdir(path.join(cache, 'analyzers'))).toEqual([])
        expect(await exists(profileLockPath(cache))).toBe(false)
      } finally {
        for (const listener of previous) process.on('SIGTERM', listener)
      }
    },
  )
})
