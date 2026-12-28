import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  detectFromJson,
  detectFromPython,
  detectRobotType,
  parseRobotTypeOverride,
  robotTypeFromPython,
  validateApiVersion,
  validateSchemaVersion,
} from '../src/detectRobotType.js'
import type { PythonStaticInfo } from '../src/pythonLiteral.js'
import type { CliOptions } from '../src/types.js'

function pythonInfo(
  requirements: Record<string, unknown> | null,
  requirementsStatus: PythonStaticInfo['requirementsStatus'] = requirements === null
    ? 'missing'
    : 'parsed',
): PythonStaticInfo {
  return {
    metadata: null,
    metadataStatus: 'missing',
    requirements,
    requirementsStatus,
  }
}

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'detect-robot-type-'))
  tempDirs.push(dir)
  return dir
}

async function writeTempFile(name: string, content: string, dir?: string): Promise<string> {
  const base = dir ?? (await makeTempDir())
  const target = path.join(base, name)
  await fs.writeFile(target, content)
  return target
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

function options(inputs: string[], extra: Partial<CliOptions> = {}): CliOptions {
  return {
    inputs,
    check: false,
    leaks: false,
    leaksDebug: false,
    ...extra,
  }
}

describe('robotTypeFromPython', () => {
  it('maps robotType values and defaults to OT-2', () => {
    expect(robotTypeFromPython({})).toBe('OT-2 Standard')
    expect(robotTypeFromPython({ robotType: 'OT-2' })).toBe('OT-2 Standard')
    expect(robotTypeFromPython({ robotType: 'Flex' })).toBe('OT-3 Standard')
    expect(robotTypeFromPython({ robotType: 'OT-3' })).toBe('OT-3 Standard')
    expect(() => robotTypeFromPython({ robotType: 'Other' })).toThrow(/robotType must be/)
  })
})

describe('validateApiVersion', () => {
  it('accepts OT-2 boundaries 2.0 through 2.28', () => {
    expect(() => validateApiVersion('OT-2 Standard', '2.0')).not.toThrow()
    expect(() => validateApiVersion('OT-2 Standard', '2.14')).not.toThrow()
    expect(() => validateApiVersion('OT-2 Standard', '2.28')).not.toThrow()
    expect(() => validateApiVersion('OT-2 Standard', '2.29')).toThrow(/OT-2 は API 2\.28 まで/)
  })

  it('accepts Flex from 2.15 and rejects older versions', () => {
    expect(() => validateApiVersion('OT-3 Standard', '2.14')).toThrow(/Flex は API 2\.15 以上/)
    expect(() => validateApiVersion('OT-3 Standard', '2.15')).not.toThrow()
    expect(() => validateApiVersion('OT-3 Standard', '2.32')).not.toThrow()
  })

  it('rejects missing and malformed apiLevel values', () => {
    expect(() => validateApiVersion('OT-2 Standard', null)).toThrow(/apiLevel/)
    expect(() => validateApiVersion('OT-2 Standard', '3.0')).toThrow(/不正な apiLevel/)
    expect(() => validateApiVersion('OT-2 Standard', '2.x')).toThrow(/不正な apiLevel/)
    expect(() => validateApiVersion('OT-2 Standard', '2.15.1')).toThrow(/不正な apiLevel/)
  })
})

describe('validateSchemaVersion', () => {
  it('accepts schemas 6 through 8 only', () => {
    expect(() => validateSchemaVersion(6)).not.toThrow()
    expect(() => validateSchemaVersion(8)).not.toThrow()
    expect(() => validateSchemaVersion(5)).toThrow(/サポート範囲外/)
    expect(() => validateSchemaVersion(9)).toThrow(/サポート範囲外/)
    expect(() => validateSchemaVersion(null)).toThrow(/schemaVersion/)
  })
})

describe('detectFromJson', () => {
  it('maps robot model to profile', () => {
    expect(detectFromJson({ robot: { model: 'OT-2 Standard' }, schemaVersion: 8 })).toEqual({
      profile: 'ot2',
      robotType: 'OT-2 Standard',
      apiVersion: null,
      schemaVersion: 8,
      source: 'json',
    })
    expect(detectFromJson({ robot: { model: 'OT-3 Standard' }, schemaVersion: 6 })).toEqual({
      profile: 'flex',
      robotType: 'OT-3 Standard',
      apiVersion: null,
      schemaVersion: 6,
      source: 'json',
    })
  })

  it('rejects invalid payloads', () => {
    expect(() => detectFromJson(null)).toThrow(/形式が不正/)
    expect(() => detectFromJson({ robot: { model: 'Other' } })).toThrow(/robot\.model/)
  })
})

describe('detectFromPython', () => {
  it('detects OT-2 by default and Flex variants', () => {
    expect(detectFromPython(pythonInfo({ apiLevel: '2.15' }))).toEqual({
      profile: 'ot2',
      robotType: 'OT-2 Standard',
      apiVersion: '2.15',
      schemaVersion: null,
      source: 'python',
    })
    expect(detectFromPython(pythonInfo({ robotType: 'Flex', apiLevel: '2.15' }))).toMatchObject({
      profile: 'flex',
      robotType: 'OT-3 Standard',
      apiVersion: '2.15',
    })
    expect(detectFromPython(pythonInfo({ robotType: 'OT-3', apiLevel: '2.16' }))).toMatchObject({
      profile: 'flex',
      robotType: 'OT-3 Standard',
    })
  })

  it('rejects missing apiLevel and incompatible api versions', () => {
    expect(() => detectFromPython(pythonInfo({}))).toThrow(/apiLevel/)
    expect(() => detectFromPython(pythonInfo({ robotType: 'Flex', apiLevel: '2.14' }))).toThrow(
      /Flex は API 2\.15 以上/,
    )
  })

  it('reports unparsed requirements separately from missing apiLevel', () => {
    expect(() => detectFromPython(pythonInfo(null, 'unparsed'))).toThrow(/静的に解析できません/)
  })

  it('falls back to metadata apiLevel when requirements omits it', () => {
    expect(
      detectFromPython({
        metadata: { apiLevel: '2.14' },
        metadataStatus: 'parsed',
        requirements: null,
        requirementsStatus: 'missing',
      }),
    ).toMatchObject({ profile: 'ot2', robotType: 'OT-2 Standard', apiVersion: '2.14' })
    expect(
      detectFromPython({
        metadata: { apiLevel: '2.14' },
        metadataStatus: 'parsed',
        requirements: { apiLevel: '2.15' },
        requirementsStatus: 'parsed',
      }),
    ).toMatchObject({ apiVersion: '2.15' })
  })
})

describe('detectRobotType with files', () => {
  it('detects JSON protocol from a file', async () => {
    const file = await writeTempFile(
      'protocol.json',
      JSON.stringify({ schemaVersion: 8, robot: { model: 'OT-3 Standard' }, commands: [] }),
    )
    const result = await detectRobotType(options([file]))
    expect(result).toEqual({
      profile: 'flex',
      robotType: 'OT-3 Standard',
      apiVersion: null,
      schemaVersion: 8,
      source: 'json',
    })
  })

  it('detects a Python protocol inside a directory tree, ignoring non-candidates', async () => {
    const dir = await makeTempDir()
    await fs.mkdir(path.join(dir, 'nested'), { recursive: true })
    await writeTempFile('helpers.py', 'def helper():\n    pass\n', dir)
    await writeTempFile('notes.json', JSON.stringify({ hello: 'world' }), dir)
    await writeTempFile(
      'protocol.py',
      'metadata = {"protocolName": "p"}\nrequirements = {"robotType": "Flex", "apiLevel": "2.20"}\ndef run(protocol):\n    pass\n',
      path.join(dir, 'nested'),
    )
    const result = await detectRobotType(options([dir]))
    expect(result.profile).toBe('flex')
    expect(result.robotType).toBe('OT-3 Standard')
    expect(result.apiVersion).toBe('2.20')
    expect(result.source).toBe('python')
  })

  it('follows symlinked protocol files inside a directory', async () => {
    if (process.platform === 'win32') return
    const dir = await makeTempDir()
    const target = await writeTempFile(
      'real-protocol.py',
      'requirements = {"apiLevel": "2.15"}\ndef run(protocol):\n    pass\n',
      dir,
    )
    const linkParent = path.join(dir, 'linked')
    await fs.mkdir(linkParent)
    await fs.symlink(target, path.join(linkParent, 'protocol.py'))
    const result = await detectRobotType(options([linkParent]))
    expect(result.profile).toBe('ot2')
  })

  it('ignores def run examples inside strings and nested definitions', async () => {
    const dir = await makeTempDir()
    await writeTempFile(
      'helpers.py',
      'EXAMPLE = """\ndef run(protocol):\n    pass\n"""\nclass Helper:\n    def run(self):\n        pass\n',
      dir,
    )
    await writeTempFile(
      'protocol.py',
      'requirements = {"apiLevel": "2.15"}\ndef run(protocol):\n    pass\n',
      dir,
    )
    const result = await detectRobotType(options([dir]))
    expect(result.profile).toBe('ot2')

    const fakeOnly = await makeTempDir()
    await writeTempFile(
      'helpers.py',
      'EXAMPLE = """\ndef run(protocol):\n    pass\n"""\n',
      fakeOnly,
    )
    await expect(detectRobotType(options([fakeOnly]))).rejects.toThrow(
      /プロトコル候補が見つかりません/,
    )
  })

  it('requires --robot-type when no candidate or multiple candidates exist', async () => {
    const dir = await makeTempDir()
    await writeTempFile('a.py', 'def run(protocol):\n    pass\n', dir)
    await writeTempFile('b.py', 'def run(protocol):\n    pass\n', dir)
    await expect(detectRobotType(options([dir]))).rejects.toThrow(/複数あります[\s\S]*--robot-type/)

    const emptyDir = await makeTempDir()
    await writeTempFile('readme.txt', 'nothing here', emptyDir)
    await expect(detectRobotType(options([emptyDir]))).rejects.toThrow(/--robot-type/)
  })

  it('mentions zip bundles when no candidate is found', async () => {
    const file = await writeTempFile('protocol.zip', 'not really a zip')
    await expect(detectRobotType(options([file]))).rejects.toThrow(/zip プロトコルバンドル/)
  })

  it('reports missing input paths', async () => {
    await expect(
      detectRobotType(options(['/definitely/does/not/exist/protocol.py'])),
    ).rejects.toThrow(/入力パスが見つかりません/)
  })

  it('rejects out-of-range JSON schema versions', async () => {
    const file = await writeTempFile(
      'protocol.json',
      JSON.stringify({ schemaVersion: 9, robot: { model: 'OT-3 Standard' }, commands: [] }),
    )
    await expect(detectRobotType(options([file]))).rejects.toThrow(/サポート範囲外/)
  })

  it('detects a Flex protocol whose requirements are mutated after assignment', async () => {
    const file = await writeTempFile(
      'protocol.py',
      'requirements = {"apiLevel": "2.15"}\nrequirements["robotType"] = "Flex"\ndef run(protocol):\n    pass\n',
    )
    const result = await detectRobotType(options([file]))
    expect(result).toMatchObject({
      profile: 'flex',
      robotType: 'OT-3 Standard',
      apiVersion: '2.15',
      source: 'python',
    })
  })

  it('rejects unsupported requirements mutations instead of defaulting to OT-2', async () => {
    const file = await writeTempFile(
      'protocol.py',
      'requirements = {"apiLevel": "2.15"}\nrequirements.update({"robotType": "Flex"})\ndef run(protocol):\n    pass\n',
    )
    await expect(detectRobotType(options([file]))).rejects.toThrow(/静的に解析できませんでした/)
  })

  it('rejects requirements writes inside module-level control flow', async () => {
    const file = await writeTempFile(
      'protocol.py',
      'requirements = {"apiLevel": "2.15"}\nif True:\n    requirements["robotType"] = "Flex"\ndef run(protocol):\n    pass\n',
    )
    await expect(detectRobotType(options([file]))).rejects.toThrow(/静的に解析できませんでした/)
  })

  it('uses --robot-type override without inspecting inputs', async () => {
    const result = await detectRobotType(options(['/no/such/input'], { robotTypeOverride: 'flex' }))
    expect(result).toMatchObject({
      profile: 'flex',
      robotType: 'OT-3 Standard',
      apiVersion: null,
      schemaVersion: null,
      source: 'override',
    })
  })

  it('parses --robot-type values', () => {
    expect(parseRobotTypeOverride(undefined)).toBeUndefined()
    expect(parseRobotTypeOverride('ot2')).toBe('ot2')
    expect(parseRobotTypeOverride('flex')).toBe('flex')
    expect(() => parseRobotTypeOverride('OT-2')).toThrow(/--robot-type/)
  })
})
