import fs from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ANALYZERS } from '../src/analyzers.js'
import { promptOverwrite, promptRobotProfile, runCli } from '../src/cli.js'
import type { CliDeps } from '../src/cli.js'
import { createLogger } from '../src/logger.js'
import { profileDirName, pythonBinary } from '../src/provision.js'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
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

async function createShim(dir: string, body: string, name = 'fake-python.cjs'): Promise<string> {
  const target = path.join(dir, name)
  await fs.writeFile(target, `#!${process.execPath}\n${body}\n`)
  await fs.chmod(target, 0o755)
  return target
}

function nodeShimDeps(): CliDeps {
  return {
    launchAnalyzer: (python) => ({ command: process.execPath, argsPrefix: [python] }),
  }
}

async function createManagedFlexEnv(cache: string): Promise<string> {
  const spec = ANALYZERS.flex
  const dir = path.join(cache, 'analyzers', profileDirName(spec))
  const python = pythonBinary(path.join(dir, '.venv'))
  await fs.mkdir(path.dirname(python), { recursive: true })
  await fs.writeFile(python, 'placeholder')
  await fs.chmod(python, 0o755)
  await fs.writeFile(
    path.join(dir, '.ready.json'),
    JSON.stringify({
      schemaVersion: 1,
      profile: spec.profile,
      python: spec.python,
      packageName: spec.packageName,
      packageVersion: spec.version,
      createdAt: '2026-01-01T00:00:00.000Z',
    }),
  )
  return python
}

function leaseFileCount(cache: string, profile: 'flex' | 'ot2'): number {
  try {
    return readdirSync(path.join(cache, 'leases', profile)).filter((name) =>
      name.endsWith('.lease'),
    ).length
  } catch {
    return 0
  }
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
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        out = collect(out)(chunk as string | Uint8Array)
        return true
      })
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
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

describe('promptRobotProfile', () => {
  it('accepts numbers and names and reprompts on invalid input', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    let written = ''
    output.on('data', (chunk: Buffer) => {
      written += chunk.toString('utf8')
    })
    const waitFor = (needle: string) =>
      new Promise<void>((resolve) => {
        if (written.includes(needle)) {
          resolve()
          return
        }
        const onData = () => {
          if (written.includes(needle)) {
            output.off('data', onData)
            resolve()
          }
        }
        output.on('data', onData)
      })

    const answer = promptRobotProfile(input, output)
    await waitFor('Choice> ')
    input.write('nope\n')
    await waitFor('Enter 1 (ot2) or 2 (flex)')
    input.write('2\n')

    await expect(answer).resolves.toBe('flex')
    expect(written).toContain('1: ot2')
    expect(written).toContain('2: flex')
  })

  it('accepts profile names case-insensitively', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const answer = promptRobotProfile(input, output)
    await new Promise((resolve) => setTimeout(resolve, 10))
    input.write('OT-2\n')
    await expect(answer).resolves.toBe('ot2')
  })

  it('fails when stdin closes before an answer', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    output.resume()
    const answer = promptRobotProfile(input, output)
    input.end()
    await expect(answer).rejects.toThrow(/selection was cancelled/)
  })
})

describe('promptOverwrite', () => {
  it('accepts yes and rejects no', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    output.resume()
    const answer = promptOverwrite('/tmp/result.json', input, output)
    await new Promise((resolve) => setTimeout(resolve, 10))
    input.write('no\n')
    await expect(answer).resolves.toBe(false)

    const inputYes = new PassThrough()
    const outputYes = new PassThrough()
    outputYes.resume()
    const answerYes = promptOverwrite('/tmp/result.json', inputYes, outputYes)
    await new Promise((resolve) => setTimeout(resolve, 10))
    inputYes.write('yes\n')
    await expect(answerYes).resolves.toBe(true)
  })

  it('treats EOF as no', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    output.resume()
    const answer = promptOverwrite('/tmp/result.json', input, output)
    input.end()
    await expect(answer).resolves.toBe(false)
  })
})

describe('runCli analyze', () => {
  it('requires protocol inputs', async () => {
    await expect(runCli(['analyze', '--json-output', '-'])).rejects.toThrow(
      /Specify a protocol file to analyze/,
    )
  })

  it('requires an output option or --check before detecting', async () => {
    await expect(runCli(['analyze', 'anything.py'])).rejects.toThrow(/--json-output/)
  })

  it('rejects invalid --robot-type values', async () => {
    await expect(
      runCli(['analyze', 'protocol.py', '--robot-type', 'OT-2', '--check']),
    ).rejects.toThrow(/--robot-type/)
  })

  it('prompts for robotType when --robot-type is omitted', async () => {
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
`,
    )
    const output = captureOutput()
    output.mock()
    const logger = createLogger({ write: () => {} })

    const code = await runCli([protocol, '--flex-python', shim, '--json-output', '-'], logger, {
      ...nodeShimDeps(),
      promptRobotProfile: async () => 'flex',
    })

    expect(code).toBe(0)
    expect(JSON.parse(output.stdout())).toEqual({
      result: { errors: [] },
      robotType: 'OT-3 Standard',
    })
    expect(output.stderr()).toContain('flex protocol output')
  })

  it('requires --robot-type in a non-interactive shell', async () => {
    const dir = await makeTempDir()
    const protocol = await writeFile(dir, 'protocol.py', ot2Protocol)
    const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true })
    try {
      await expect(runCli(['analyze', protocol, '--check'])).rejects.toThrow(
        /Specify --robot-type ot2\|flex/,
      )
    } finally {
      if (original != null) {
        Object.defineProperty(process.stdin, 'isTTY', original)
      } else {
        delete (process.stdin as unknown as Record<string, unknown>)['isTTY']
      }
    }
  })

  it('analyzes a Flex protocol with an injected python override', async () => {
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
`,
    )
    const output = captureOutput()
    output.mock()
    const logger = createLogger({ write: () => {} })

    const code = await runCli(
      [protocol, '--robot-type', 'flex', '--flex-python', shim, '--json-output', '-'],
      logger,
      nodeShimDeps(),
    )

    expect(code).toBe(0)
    expect(JSON.parse(output.stdout())).toEqual({
      result: { errors: [] },
      robotType: 'OT-3 Standard',
    })
    expect(output.stderr()).toContain('flex protocol output')
  })

  it('resolves relative python override paths before launching', async () => {
    const dir = await makeTempDir()
    const protocol = await writeFile(dir, 'protocol.py', flexProtocol)
    const shim = await createShim(
      dir,
      `
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.writeFileSync(
  args[args.indexOf('--json-output') + 1],
  JSON.stringify({ result: { errors: [] } }),
)
process.exit(0)
`,
    )
    const relativeShim = path.relative(process.cwd(), shim)
    captureOutput().mock()
    let observedPython: string | undefined

    const code = await runCli(
      [protocol, '--robot-type', 'flex', '--flex-python', relativeShim, '--json-output', '-'],
      createLogger({ write: () => {} }),
      {
        launchAnalyzer: (python) => {
          observedPython = python
          return { command: process.execPath, argsPrefix: [shim] }
        },
      },
    )

    expect(code).toBe(0)
    expect(observedPython).toBe(path.resolve(shim))
  })

  it('derives default output paths from the input file name', async () => {
    const dir = await makeTempDir()
    const protocol = await writeFile(dir, 'BCAproteinassay.py', flexProtocol)
    const shim = await createShim(
      dir,
      `
const fs = require('node:fs')
const args = process.argv.slice(2)
const index = args.indexOf('--json-output')
if (index !== -1) fs.writeFileSync(args[index + 1], JSON.stringify({ result: { errors: [] } }))
process.exit(0)
`,
    )
    captureOutput().mock()
    const logger = createLogger({ write: () => {} })

    expect(
      await runCli(
        [protocol, '--robot-type', 'flex', '--flex-python', shim, '--json-output'],
        logger,
        nodeShimDeps(),
      ),
    ).toBe(0)
    const jsonPath = path.join(dir, 'BCAproteinassay.analysis.json')
    expect(JSON.parse(await fs.readFile(jsonPath, 'utf8'))).toEqual({ result: { errors: [] } })

    let confirmedPath: string | undefined
    const declined = await runCli(
      [protocol, '--robot-type', 'flex', '--flex-python', shim, '--json-output'],
      logger,
      {
        ...nodeShimDeps(),
        confirmOverwrite: async (filePath) => {
          confirmedPath = filePath
          return false
        },
      },
    )
    expect(declined).toBe(0)
    expect(confirmedPath).toBe(jsonPath)
  })

  it('accepts a bare output flag followed by another option', async () => {
    const dir = await makeTempDir()
    const protocol = await writeFile(dir, 'protocol.py', flexProtocol)
    const shim = await createShim(
      dir,
      `
const fs = require('node:fs')
const args = process.argv.slice(2)
const index = args.indexOf('--json-output')
if (index !== -1) fs.writeFileSync(args[index + 1], JSON.stringify({ checked: true }))
process.exit(0)
`,
    )
    captureOutput().mock()

    const code = await runCli(
      [protocol, '--json-output', '--check', '--robot-type', 'flex', '--flex-python', shim],
      createLogger({ write: () => {} }),
      nodeShimDeps(),
    )

    expect(code).toBe(0)
    const outPath = path.join(dir, 'protocol.analysis.json')
    expect(JSON.parse(await fs.readFile(outPath, 'utf8'))).toEqual({ checked: true })
  })

  it('requires a single file input for default output names', async () => {
    const dir = await makeTempDir()
    const first = await writeFile(dir, 'a.py', flexProtocol)
    const second = await writeFile(dir, 'b.py', flexProtocol)
    const shim = await createShim(dir, 'process.exit(0)')
    captureOutput().mock()

    await expect(
      runCli(
        [first, second, '--robot-type', 'flex', '--flex-python', shim, '--json-output'],
        createLogger({ write: () => {} }),
        nodeShimDeps(),
      ),
    ).rejects.toThrow(/requires exactly one input file/)
  })

  it('asks before overwriting an existing output file', async () => {
    const dir = await makeTempDir()
    const protocol = await writeFile(dir, 'protocol.py', flexProtocol)
    const existing = path.join(dir, 'result.json')
    await fs.writeFile(existing, 'OLD')
    const shim = await createShim(
      dir,
      `
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.writeFileSync(args[args.indexOf('--json-output') + 1], JSON.stringify({ ok: true }))
process.exit(0)
`,
    )
    captureOutput().mock()
    let promptedPath: string | undefined
    let launched = false
    const declined = await runCli(
      [protocol, '--robot-type', 'flex', '--flex-python', shim, '--json-output', existing],
      createLogger({ write: () => {} }),
      {
        confirmOverwrite: async (filePath) => {
          promptedPath = filePath
          return false
        },
        launchAnalyzer: (python) => {
          launched = true
          return { command: process.execPath, argsPrefix: [python] }
        },
      },
    )
    expect(declined).toBe(0)
    expect(promptedPath).toBe(existing)
    expect(launched).toBe(false)
    expect(await fs.readFile(existing, 'utf8')).toBe('OLD')

    const accepted = await runCli(
      [protocol, '--robot-type', 'flex', '--flex-python', shim, '--json-output', existing],
      createLogger({ write: () => {} }),
      {
        ...nodeShimDeps(),
        confirmOverwrite: async (filePath) => {
          promptedPath = filePath
          return true
        },
      },
    )
    expect(accepted).toBe(0)
    expect(promptedPath).toBe(existing)
    expect(JSON.parse(await fs.readFile(existing, 'utf8'))).toEqual({ ok: true })

    launched = false
    const cancelledCheck = await runCli(
      [
        protocol,
        '--robot-type',
        'flex',
        '--flex-python',
        shim,
        '--json-output',
        existing,
        '--check',
      ],
      createLogger({ write: () => {} }),
      {
        confirmOverwrite: async () => false,
        launchAnalyzer: (python) => {
          launched = true
          return { command: process.execPath, argsPrefix: [python] }
        },
      },
    )
    expect(cancelledCheck).toBe(1)
    expect(launched).toBe(false)
  })

  it('requires --overwrite for existing outputs in a non-interactive shell', async () => {
    const dir = await makeTempDir()
    const protocol = await writeFile(dir, 'protocol.py', flexProtocol)
    const existing = path.join(dir, 'result.json')
    await fs.writeFile(existing, 'OLD')
    const shim = await createShim(
      dir,
      `
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.writeFileSync(args[args.indexOf('--json-output') + 1], JSON.stringify({ ok: true }))
process.exit(0)
`,
    )
    captureOutput().mock()
    const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true })
    try {
      await expect(
        runCli(
          [protocol, '--robot-type', 'flex', '--flex-python', shim, '--json-output', existing],
          createLogger({ write: () => {} }),
          nodeShimDeps(),
        ),
      ).rejects.toThrow(/--overwrite/)
      expect(await fs.readFile(existing, 'utf8')).toBe('OLD')

      const code = await runCli(
        [
          protocol,
          '--robot-type',
          'flex',
          '--flex-python',
          shim,
          '--json-output',
          existing,
          '--overwrite',
        ],
        createLogger({ write: () => {} }),
        nodeShimDeps(),
      )
      expect(code).toBe(0)
      expect(JSON.parse(await fs.readFile(existing, 'utf8'))).toEqual({ ok: true })
    } finally {
      if (original != null) {
        Object.defineProperty(process.stdin, 'isTTY', original)
      } else {
        delete (process.stdin as unknown as Record<string, unknown>)['isTTY']
      }
    }
  })

  it('analyzes an OT-2 python protocol and logs selection in verbose mode', async () => {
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
`,
    )
    const output = captureOutput()
    output.mock()
    const logMessages: string[] = []
    const logger = createLogger({ verbose: true, write: (chunk) => logMessages.push(chunk) })

    const code = await runCli(
      [
        'analyze',
        protocol,
        '--robot-type',
        'ot2',
        '--ot2-python',
        shim,
        '--json-output',
        '-',
        '--verbose',
      ],
      logger,
      nodeShimDeps(),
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
`,
    )
    captureOutput().mock()

    const code = await runCli(
      ['analyze', protocol, '--robot-type', 'flex', '--flex-python', shim, '--check'],
      createLogger({ write: () => {} }),
      nodeShimDeps(),
    )
    expect(code).toBe(255)
  })

  it('holds an in-use lease while the analyzer runs', async () => {
    const dir = await makeTempDir()
    const cache = await makeTempDir()
    const protocol = await writeFile(dir, 'protocol.py', flexProtocol)
    const python = await createManagedFlexEnv(cache)
    const shim = await createShim(
      dir,
      `
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.writeFileSync(
  args[args.indexOf('--json-output') + 1],
  JSON.stringify({ result: { errors: [] } }),
)
process.exit(0)
`,
    )
    const output = captureOutput()
    output.mock()
    let observedPython: string | undefined
    let leasesDuringRun = -1

    const code = await runCli(
      [protocol, '--robot-type', 'flex', '--json-output', '-'],
      createLogger({ write: () => {} }),
      {
        cacheRoot: cache,
        launchAnalyzer: (selectedPython) => {
          observedPython = selectedPython
          leasesDuringRun = leaseFileCount(cache, 'flex')
          return { command: process.execPath, argsPrefix: [shim] }
        },
      },
    )

    expect(code).toBe(0)
    expect(observedPython).toBe(python)
    expect(leasesDuringRun).toBe(1)
    expect(leaseFileCount(cache, 'flex')).toBe(0)
    expect(JSON.parse(output.stdout())).toEqual({ result: { errors: [] } })
  })

  it('releases the in-use lease when the analyzer fails', async () => {
    const dir = await makeTempDir()
    const cache = await makeTempDir()
    const protocol = await writeFile(dir, 'protocol.py', flexProtocol)
    await createManagedFlexEnv(cache)
    const shim = await createShim(dir, 'process.exit(255)')
    captureOutput().mock()

    const code = await runCli(
      [protocol, '--robot-type', 'flex', '--json-output', '-'],
      createLogger({ write: () => {} }),
      {
        cacheRoot: cache,
        launchAnalyzer: () => ({ command: process.execPath, argsPrefix: [shim] }),
      },
    )
    expect(code).toBe(255)
    expect(leaseFileCount(cache, 'flex')).toBe(0)
  })

  it('validates a python override path before running', async () => {
    const dir = await makeTempDir()
    const protocol = await writeFile(dir, 'protocol.py', flexProtocol)
    await expect(
      runCli(
        [
          'analyze',
          protocol,
          '--robot-type',
          'flex',
          '--flex-python',
          path.join(dir, 'missing-python'),
          '--json-output',
          '-',
        ],
        createLogger({ write: () => {} }),
      ),
    ).rejects.toThrow(/Python executable/)
  })

  it('rejects unknown options with the parse error', async () => {
    await expect(
      runCli(['analyze', 'protocol.py', '--nope'], createLogger({ write: () => {} })),
    ).rejects.toThrow(/Unknown option/)
  })

  it('rejects options that belong to the other command', async () => {
    await expect(runCli(['analyze', 'protocol.py', '--profile', 'ot2'])).rejects.toThrow(
      /Unknown option/,
    )
    await expect(runCli(['env', 'status', '--json-output', '-'])).rejects.toThrow(/Unknown option/)
  })

  it('prints help and version', async () => {
    const output = captureOutput()
    output.mock()

    expect(await runCli(['--help'])).toBe(0)
    expect(output.stdout()).toContain('Usage: protocol-analyze')
    expect(output.stdout()).toContain('paz <command>')
    expect(await runCli(['analyze', '--help'])).toBe(0)
    expect(await runCli(['--version'])).toBe(0)

    const pkg = JSON.parse(
      await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version: string }
    expect(output.stdout()).toContain(pkg.version)
  })

  it('validates the unselected python override and warns when it is unused', async () => {
    const dir = await makeTempDir()
    const protocol = await writeFile(dir, 'protocol.py', ot2Protocol)
    captureOutput().mock()

    await expect(
      runCli(
        [
          'analyze',
          protocol,
          '--robot-type',
          'ot2',
          '--flex-python',
          path.join(dir, 'missing-python'),
          '--ot2-python',
          await createShim(dir, 'process.exit(0)', 'ot2-python.cjs'),
          '--check',
        ],
        createLogger({ write: () => {} }),
      ),
    ).rejects.toThrow(/Python executable/)

    const messages: string[] = []
    const logger = createLogger({ write: (chunk) => messages.push(chunk) })
    const code = await runCli(
      [
        'analyze',
        protocol,
        '--robot-type',
        'ot2',
        '--ot2-python',
        await createShim(dir, 'process.exit(0)', 'ot2-python-2.cjs'),
        '--flex-python',
        await createShim(dir, 'process.exit(0)', 'flex-python.cjs'),
        '--check',
      ],
      logger,
      nodeShimDeps(),
    )
    expect(code).toBe(0)
    expect(messages.join('')).toContain('--flex-python will not be used')
  })

  it('does not treat arguments after -- as help or version flags', async () => {
    await expect(
      runCli(['analyze', '--check', '--', '--help'], createLogger({ write: () => {} })),
    ).rejects.toThrow(/Input path not found/)
    await expect(
      runCli(['analyze', '--check', '--', '--version'], createLogger({ write: () => {} })),
    ).rejects.toThrow(/Input path not found/)
  })
})

describe('runCli env', () => {
  it('explains the required env subcommand', async () => {
    await expect(runCli(['env'])).rejects.toThrow(/Specify an env subcommand/)
    await expect(runCli(['env', 'bogus'])).rejects.toThrow(/Specify an env subcommand/)
  })

  it('rejects extra positional arguments for env commands', async () => {
    await expect(runCli(['env', 'clean', 'ot2', '--yes'])).rejects.toThrow(
      /extra positional arguments/,
    )
    await expect(runCli(['env', 'setup', 'extra'])).rejects.toThrow(/extra positional arguments/)
  })

  it('rejects invalid --profile values for clean', async () => {
    await expect(runCli(['env', 'clean', '--profile', 'bad', '--yes'])).rejects.toThrow(/--profile/)
  })

  it('rejects clean-only options for setup and status', async () => {
    await expect(runCli(['env', 'status', '--profile', 'flex'])).rejects.toThrow(
      /env status does not accept --profile/,
    )
    await expect(runCli(['env', 'setup', '--profile', 'ot2'])).rejects.toThrow(
      /env setup does not accept --profile/,
    )
    await expect(runCli(['env', 'status', '--yes'])).rejects.toThrow(
      /env status does not accept --yes/,
    )
    await expect(runCli(['env', 'setup', '--profile', 'flex', '--yes'])).rejects.toThrow(
      /--profile, --yes/,
    )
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

  it('prints status for both profiles without touching the host cache', async () => {
    const cache = await makeTempDir()
    const output = captureOutput()
    output.mock()
    const code = await runCli(['env', 'status'], createLogger({ write: () => {} }), {
      cacheRoot: cache,
    })
    expect(code).toBe(0)
    expect(output.stdout()).toContain('flex: not ready')
    expect(output.stdout()).toContain('ot2: not ready')
  })

  it('cleans only the selected profile in the injected cache', async () => {
    const cache = await makeTempDir()
    const analyzersDir = path.join(cache, 'analyzers')
    const ot2Dir = path.join(analyzersDir, 'ot2-opentrons-9.0.0-py3.12-test')
    const tmpOt2Dir = path.join(analyzersDir, '.tmp-ot2-opentrons-8.0.0-test')
    const flexDir = path.join(analyzersDir, 'flex-opentrons-10.2.0-py3.12-test')
    await fs.mkdir(ot2Dir, { recursive: true })
    await fs.mkdir(tmpOt2Dir, { recursive: true })
    await fs.mkdir(flexDir, { recursive: true })
    const output = captureOutput()
    output.mock()

    const code = await runCli(['env', 'clean', '--profile', 'ot2', '--yes'], undefined, {
      cacheRoot: cache,
    })

    expect(code).toBe(0)
    expect(await fs.readdir(analyzersDir)).toEqual(['flex-opentrons-10.2.0-py3.12-test'])
  })
})
