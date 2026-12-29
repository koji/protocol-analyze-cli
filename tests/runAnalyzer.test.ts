import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createLogger } from '../src/logger.js'
import type { Logger } from '../src/logger.js'
import {
  analyzerStdio,
  buildAnalyzerArgs,
  runAnalyzer,
  validateAnalyzerOptions,
} from '../src/runAnalyzer.js'
import type { AnalyzerIO, AnalyzerLaunch, TempOutputs } from '../src/runAnalyzer.js'
import type { CliOptions } from '../src/types.js'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'run-analyzer-test-'))
  tempDirs.push(dir)
  return dir
}

function baseOptions(overrides: Partial<CliOptions> = {}): CliOptions {
  return {
    inputs: ['protocol.py'],
    check: false,
    leaks: false,
    leaksDebug: false,
    ...overrides,
  }
}

function silentLogger(): Logger {
  return createLogger({ write: () => {} })
}

interface CapturedIO {
  io: AnalyzerIO
  stdout(): string
  stderr(): string
}

function captureIO(): CapturedIO {
  const out: Buffer[] = []
  const err: Buffer[] = []
  const toBuffer = (chunk: Buffer | string) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return {
    io: {
      writeStdout(chunk) {
        out.push(toBuffer(chunk))
      },
      writeStderr(chunk) {
        err.push(toBuffer(chunk))
      },
    },
    stdout() {
      return Buffer.concat(out).toString('utf8')
    },
    stderr() {
      return Buffer.concat(err).toString('utf8')
    },
  }
}

async function createShim(dir: string, name: string, body: string): Promise<AnalyzerLaunch> {
  const target = path.join(dir, name)
  await fs.writeFile(target, `${body}\n`)
  return { command: process.execPath, argsPrefix: [target] }
}

describe('validateAnalyzerOptions', () => {
  it('requires an output option or --check', () => {
    expect(() => validateAnalyzerOptions(baseOptions())).toThrow(/--json-output/)
    expect(() => validateAnalyzerOptions(baseOptions({ check: true }))).not.toThrow()
    expect(() => validateAnalyzerOptions(baseOptions({ jsonOutput: 'out.json' }))).not.toThrow()
  })
})

describe('buildAnalyzerArgs', () => {
  it('forwards analyzer options and temp output paths', () => {
    const temp: TempOutputs = {
      jsonStdout: true,
      jsonPath: '/tmp/analysis.json',
    }
    const args = buildAnalyzerArgs(
      baseOptions({
        inputs: ['a.py', 'b.json'],
        check: true,
        rtpValues: 'values.json',
        rtpFiles: 'files.json',
        logOutput: 'analyze.log',
        logLevel: 'debug',
        leaks: true,
        leaksDebug: true,
        jsonOutput: '-',
      }),
      temp,
    )
    expect(args).toEqual([
      '-m',
      'opentrons.cli',
      'analyze',
      '--check',
      '--rtp-values',
      'values.json',
      '--rtp-files',
      'files.json',
      '--log-output',
      'analyze.log',
      '--log-level',
      'debug',
      '--leaks',
      '--leaks-debug',
      '--json-output',
      '/tmp/analysis.json',
      '--',
      'a.py',
      'b.json',
    ])
  })

  it('passes the staged output path to python', () => {
    const args = buildAnalyzerArgs(baseOptions({ jsonOutput: 'out.json' }), {
      jsonStdout: false,
      jsonPath: '/tmp/staged.json',
    })
    expect(args).toEqual([
      '-m',
      'opentrons.cli',
      'analyze',
      '--json-output',
      '/tmp/staged.json',
      '--',
      'protocol.py',
    ])
  })

  it('omits output flags when only --check is requested', () => {
    const args = buildAnalyzerArgs(baseOptions({ check: true }), {
      jsonStdout: false,
      jsonPath: '/tmp/unused.json',
    })
    expect(args).toEqual(['-m', 'opentrons.cli', 'analyze', '--check', '--', 'protocol.py'])
  })

  it('terminates options before forwarding option-like input paths', () => {
    const args = buildAnalyzerArgs(baseOptions({ check: true, inputs: ['--protocol.py'] }), {
      jsonStdout: false,
      jsonPath: '/tmp/unused.json',
    })
    expect(args.slice(-2)).toEqual(['--', '--protocol.py'])
  })
})

describe('analyzerStdio', () => {
  it('inherits stdin only for interactive leak debugging', () => {
    expect(analyzerStdio(false)).toEqual(['ignore', 'pipe', 'pipe'])
    expect(analyzerStdio(true)).toEqual(['inherit', 'pipe', 'pipe'])
  })
})

describe('runAnalyzer', () => {
  it('moves python stdout to stderr, writes temp json to stdout, and cleans up', async () => {
    const dir = await makeTempDir()
    const shim = await createShim(
      dir,
      'fake-python.cjs',
      `
const fs = require('node:fs')
const args = process.argv.slice(2)
const outIndex = args.indexOf('--json-output')
const outPath = args[outIndex + 1]
console.log('protocol print noise')
console.error('OUT_DIR=' + require('node:path').dirname(outPath))
fs.writeFileSync(outPath, JSON.stringify({ result: { errors: [] } }))
process.exit(0)
`,
    )
    const captured = captureIO()
    const code = await runAnalyzer(
      shim,
      baseOptions({ jsonOutput: '-' }),
      silentLogger(),
      captured.io,
    )

    expect(code).toBe(0)
    expect(captured.stdout()).toBe('{"result":{"errors":[]}}')
    expect(captured.stderr()).toContain('protocol print noise')
    const outDirLine = captured
      .stderr()
      .split('\n')
      .find((line) => line.startsWith('OUT_DIR='))
    expect(outDirLine).toBeDefined()
    const tempDir = outDirLine!.slice('OUT_DIR='.length)
    await expect(fs.access(tempDir)).rejects.toThrow(/ENOENT/)
  })

  it('emits json to stdout even when --check exits non-zero with a result file', async () => {
    const dir = await makeTempDir()
    const shim = await createShim(
      dir,
      'fake-python.cjs',
      `
const fs = require('node:fs')
const args = process.argv.slice(2)
const outPath = args[args.indexOf('--json-output') + 1]
fs.writeFileSync(outPath, JSON.stringify({ result: { errors: ['broken'] } }))
process.exit(255)
`,
    )
    const captured = captureIO()
    const code = await runAnalyzer(
      shim,
      baseOptions({ check: true, jsonOutput: '-' }),
      silentLogger(),
      captured.io,
    )

    expect(code).toBe(255)
    expect(captured.stdout()).toBe('{"result":{"errors":["broken"]}}')
  })

  it('propagates exit codes and leaves stdout empty when no output file exists', async () => {
    const dir = await makeTempDir()
    const shim = await createShim(
      dir,
      'fake-python.cjs',
      `
console.log('some log line')
process.exit(7)
`,
    )
    const captured = captureIO()
    const code = await runAnalyzer(
      shim,
      baseOptions({ jsonOutput: '-' }),
      silentLogger(),
      captured.io,
    )

    expect(code).toBe(7)
    expect(captured.stdout()).toBe('')
    expect(captured.stderr()).toContain('some log line')
  })

  it('passes an explicit output path to python and leaves stdout untouched', async () => {
    const dir = await makeTempDir()
    const outFile = path.join(dir, 'result.json')
    const shim = await createShim(
      dir,
      'fake-python.cjs',
      `
const fs = require('node:fs')
const args = process.argv.slice(2)
const outPath = args[args.indexOf('--json-output') + 1]
fs.writeFileSync(outPath, JSON.stringify({ ok: true }))
process.exit(0)
`,
    )
    const captured = captureIO()
    const code = await runAnalyzer(
      shim,
      baseOptions({ jsonOutput: outFile }),
      silentLogger(),
      captured.io,
    )

    expect(code).toBe(0)
    expect(captured.stdout()).toBe('')
    expect(JSON.parse(await fs.readFile(outFile, 'utf8'))).toEqual({ ok: true })
  })

  it.skipIf(process.platform === 'win32')(
    'maps child termination by signal to 128 + signal',
    async () => {
      const dir = await makeTempDir()
      const shim = await createShim(
        dir,
        'fake-python.cjs',
        `
process.kill(process.pid, 'SIGINT')
`,
      )
      const captured = captureIO()
      const code = await runAnalyzer(
        shim,
        baseOptions({ jsonOutput: '-' }),
        silentLogger(),
        captured.io,
      )
      expect(code).toBe(130)
    },
  )

  it('rejects when the analyzer succeeds without creating the stdout output file', async () => {
    const dir = await makeTempDir()
    const shim = await createShim(
      dir,
      'fake-python.cjs',
      `
process.exit(0)
`,
    )
    const captured = captureIO()
    await expect(
      runAnalyzer(shim, baseOptions({ jsonOutput: '-' }), silentLogger(), captured.io),
    ).rejects.toThrow(/did not produce JSON output/)
  })

  it('does not clobber an existing output unless overwrite was authorized', async () => {
    const dir = await makeTempDir()
    const target = path.join(dir, 'out.json')
    await fs.writeFile(target, 'ORIGINAL')
    const shim = await createShim(
      dir,
      'fake-python.cjs',
      `
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.writeFileSync(args[args.indexOf('--json-output') + 1], JSON.stringify({ ok: true }))
process.exit(0)
`,
    )
    const captured = captureIO()
    await expect(
      runAnalyzer(shim, baseOptions({ jsonOutput: target }), silentLogger(), captured.io),
    ).rejects.toThrow(/already exists/)
    expect(await fs.readFile(target, 'utf8')).toBe('ORIGINAL')

    const code = await runAnalyzer(
      shim,
      baseOptions({ jsonOutput: target, overwrite: true }),
      silentLogger(),
      captured.io,
    )
    expect(code).toBe(0)
    expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual({ ok: true })
  })

  it('publishes new outputs atomically when two runs race', async () => {
    const dir = await makeTempDir()
    const target = path.join(dir, 'out.json')
    const shim = await createShim(
      dir,
      'fake-python.cjs',
      `
const fs = require('node:fs')
const args = process.argv.slice(2)
const outPath = args[args.indexOf('--json-output') + 1]
setTimeout(() => {
  fs.writeFileSync(outPath, JSON.stringify({ ok: true }))
  process.exit(0)
}, 30)
`,
    )
    const results = await Promise.allSettled([
      runAnalyzer(shim, baseOptions({ jsonOutput: target }), silentLogger(), captureIO().io),
      runAnalyzer(shim, baseOptions({ jsonOutput: target }), silentLogger(), captureIO().io),
    ])
    const fulfilled = results.filter((result) => result.status === 'fulfilled')
    const rejected = results.filter((result) => result.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason.message).toMatch(/already exists/)
    expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual({ ok: true })
    const entries = await fs.readdir(dir)
    expect(entries.filter((name) => name.includes('.out.json.tmp-'))).toEqual([])
  })

  it('rejects when the python executable cannot be started', async () => {
    await expect(
      runAnalyzer(
        '/definitely/missing/python',
        baseOptions({ check: true }),
        silentLogger(),
        captureIO().io,
      ),
    ).rejects.toThrow(/Could not start the Python analyzer/)
  })
})
