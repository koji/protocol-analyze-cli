import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.js'
import { createLogger } from '../src/logger.js'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })))
  vi.restoreAllMocks()
})

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-test-'))
  tempDirs.push(dir)
  return dir
}

async function writeFile(dir: string, name: string, content: string): Promise<string> {
  const target = path.join(dir, name)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, content)
  return target
}

async function createShim(dir: string, body: string): Promise<string> {
  const target = path.join(dir, 'fake-python.cjs')
  await fs.writeFile(target, `#!${process.execPath}\n${body}\n`)
  await fs.chmod(target, 0o755)
  return target
}

function captureOutput(): {
  stdout(): string
  stderr(): string
  mock: () => void
} {
  let out = ''
  let err = ''
  const collect = (current: string) => (chunk: string | Uint8Array) =>
    current + (typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
  return {
    mock() {
      vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
        out = collect(out)(chunk as string | Uint8Array)
        return true
      })
      vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
        err = collect(err)(chunk as string | Uint8Array)
        return true
      })
    },
    stdout() {
      return out
    },
    stderr() {
      return err
    },
  }
}

const flexProtocol = `metadata = {"protocolName": "flex test"}
requirements = {"robotType": "Flex", "apiLevel": "2.15"}

def run(protocol):
    pass
`

const ot2Protocol = `metadata = {"protocolName": "ot2 test"}
requirements = {"apiLevel": "2.15"}

def run(protocol):
    pass
`

describe('runCli analyze', () => {
  it('requires protocol inputs', async () => {
    await expect(runCli(['analyze', '--json-output', '-'])).rejects.toThrow(
      /プロトコルファイルを指定してください/
    )
  })

  it('requires an output option or --check before detecting', async () => {
    await expect(runCli(['analyze', 'anything.py'])).rejects.toThrow(/--json-output/)
    await expect(
      runCli(['analyze', 'anything.py', '--json-output', '-', '--human-json-output', '-'])
    ).rejects.toThrow(/同時に - にすることはできません/)
  })

  it('rejects invalid --robot-type values', async () => {
    await expect(
      runCli(['analyze', 'protocol.py', '--robot-type', 'OT-2', '--check'])
    ).rejects.toThrow(/--robot-type/)
  })

  it('analyzes a detected Flex protocol with an injected python override', async () => {
    const dir = await makeTempDir()
    const protocol = await writeFile(dir, 'protocol.py', flexProtocol)
    const shim = await createShim(
      dir,
      `
const fs = require('node:fs')
const args = process.argv.slice(2)
const outPath = args[args.indexOf('--json-output') + 1]
console.log('flex protocol output')
fs.writeFileSync(outPath, JSON.stringify({ result: { errors: [] }, robotType: 'OT-3 Standard' }))
process.exit(0)
`
    )
    const output = captureOutput()
    output.mock()
    const logger = createLogger({ write: () => {} })

    const code = await runCli(
      [protocol, '--flex-python', shim, '--json-output', '-'],
      logger
    )

    expect(code).toBe(0)
    expect(JSON.parse(output.stdout())).toEqual({
      result: { errors: [] },
      robotType: 'OT-3 Standard',
    })
    expect(output.stderr()).toContain('flex protocol output')
  })

  it('analyzes a default OT-2 python protocol and logs detection in verbose mode', async () => {
    const dir = await makeTempDir()
    const protocol = await writeFile(dir, 'protocol.py', ot2Protocol)
    const shim = await createShim(
      dir,
      `
const fs = require('node:fs')
const args = process.argv.slice(2)
const outPath = args[args.indexOf('--json-output') + 1]
fs.writeFileSync(outPath, JSON.stringify({ result: { errors: [] }, robotType: 'OT-2 Standard' }))
process.exit(0)
`
    )
    const output = captureOutput()
    output.mock()
    const logMessages: string[] = []
    const logger = createLogger({ verbose: true, write: chunk => logMessages.push(chunk) })

    const code = await runCli(
      ['analyze', protocol, '--ot2-python', shim, '--json-output', '-', '--verbose'],
      logger
    )

    expect(code).toBe(0)
    expect(JSON.parse(output.stdout()).robotType).toBe('OT-2 Standard')
    expect(logMessages.join('')).toContain('robotType=OT-2 Standard profile=ot2')
    expect(logMessages.join('')).toContain('exec:')
  })

  it('propagates the analyzer exit code from --check', async () => {
    const dir = await makeTempDir()
    const protocol = await writeFile(dir, 'protocol.py', flexProtocol)
    const shim = await createShim(
      dir,
      `
process.exit(255)
`
    )
    captureOutput().mock()

    const code = await runCli(
      ['analyze', protocol, '--flex-python', shim, '--check'],
      createLogger({ write: () => {} })
    )
    expect(code).toBe(255)
  })

  it('rejects when no protocol candidate is found', async () => {
    const dir = await makeTempDir()
    const file = await writeFile(dir, 'notes.txt', 'not a protocol')
    await expect(
      runCli(['analyze', file, '--json-output', '-'], createLogger({ write: () => {} }))
    ).rejects.toThrow(/プロトコル候補が見つかりません/)
  })

  it('validates a python override path before running', async () => {
    const dir = await makeTempDir()
    const protocol = await writeFile(dir, 'protocol.py', flexProtocol)
    await expect(
      runCli(
        [
          'analyze',
          protocol,
          '--flex-python',
          path.join(dir, 'missing-python'),
          '--json-output',
          '-',
        ],
        createLogger({ write: () => {} })
      )
    ).rejects.toThrow(/Python 実行ファイル/)
  })

  it('rejects unknown options with the parse error', async () => {
    await expect(
      runCli(['analyze', 'protocol.py', '--nope'], createLogger({ write: () => {} }))
    ).rejects.toThrow(/Unknown option/)
  })
})

describe('runCli env', () => {
  it('explains the required env subcommand', async () => {
    await expect(runCli(['env'])).rejects.toThrow(/env サブコマンド/)
    await expect(runCli(['env', 'bogus'])).rejects.toThrow(/env サブコマンド/)
  })

  it('rejects invalid --profile values for clean', async () => {
    await expect(
      runCli(['env', 'clean', '--profile', 'bad', '--yes'])
    ).rejects.toThrow(/--profile/)
  })

  it('requires --yes in a non-interactive shell for clean', async () => {
    const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true })
    try {
      await expect(runCli(['env', 'clean'])).rejects.toThrow(/--yes/)
    } finally {
      if (original != null) {
        Object.defineProperty(process.stdin, 'isTTY', original)
      } else {
        delete (process.stdin as unknown as Record<string, unknown>)['isTTY']
      }
    }
  })

  it('prints status for both profiles', async () => {
    const output = captureOutput()
    output.mock()
    const code = await runCli(['env', 'status'], createLogger({ write: () => {} }))
    expect(code).toBe(0)
    expect(output.stdout()).toContain('flex:')
    expect(output.stdout()).toContain('ot2:')
  })
})
