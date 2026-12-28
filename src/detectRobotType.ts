import fs from 'node:fs/promises'
import path from 'node:path'
import type { CliOptions, DetectionResult, RobotProfile, RobotType } from './types.js'
import { extractPythonStaticInfo, hasTopLevelRunFunction } from './pythonLiteral.js'
import type { PythonStaticInfo } from './pythonLiteral.js'

export function parseRobotTypeOverride(value: string | undefined): RobotProfile | undefined {
  if (value === undefined) return undefined
  if (value === 'ot2' || value === 'flex') return value
  throw new Error(`--robot-type は ot2 または flex を指定してください: ${value}`)
}

export function robotTypeFromPython(requirements: Record<string, unknown>): RobotType {
  const value = requirements['robotType']
  if (value == null) return 'OT-2 Standard'
  if (value === 'OT-2') return 'OT-2 Standard'
  if (value === 'Flex' || value === 'OT-3') return 'OT-3 Standard'
  throw new Error(`robotType must be 'OT-2' or 'Flex', got ${JSON.stringify(value)}`)
}

export function robotTypeForProfile(profile: RobotProfile): RobotType {
  return profile === 'flex' ? 'OT-3 Standard' : 'OT-2 Standard'
}

export function validateApiVersion(robotType: RobotType, apiVersion: string | null): void {
  if (apiVersion == null) {
    throw new Error('apiLevel がプロトコルに定義されていません')
  }
  const match = /^(\d+)\.(\d+)$/.exec(apiVersion)
  if (match === null || Number(match[1]) !== 2) {
    throw new Error(`不正な apiLevel: ${apiVersion}`)
  }
  const minor = Number(match[2])
  if (robotType === 'OT-3 Standard' && minor < 15) {
    throw new Error(`Flex は API 2.15 以上が必要です (指定: ${apiVersion})`)
  }
  if (robotType === 'OT-2 Standard' && minor > 28) {
    throw new Error(
      `OT-2 は API 2.28 までです (指定: ${apiVersion})。` +
        'Flex 用プロトコルなら robotType を Flex に設定してください。',
    )
  }
}

export function validateSchemaVersion(schemaVersion: number | null): void {
  if (schemaVersion == null) {
    throw new Error('JSON プロトコルの schemaVersion が定義されていません')
  }
  if (!Number.isInteger(schemaVersion) || schemaVersion < 6 || schemaVersion > 8) {
    throw new Error(
      `JSON プロトコルの schemaVersion がサポート範囲外です: ${schemaVersion} (対応: 6〜8)`,
    )
  }
}

export function detectFromJson(json: unknown): DetectionResult {
  if (typeof json !== 'object' || json == null) {
    throw new Error('JSON プロトコルの形式が不正です')
  }
  const obj = json as Record<string, unknown>
  const robot = obj['robot'] as Record<string, unknown> | undefined
  const model = robot?.['model']
  if (model !== 'OT-2 Standard' && model !== 'OT-3 Standard') {
    throw new Error(`JSON プロトコルの robot.model が不正です: ${String(model)}`)
  }
  return {
    profile: model === 'OT-2 Standard' ? 'ot2' : 'flex',
    robotType: model,
    apiVersion: null,
    schemaVersion: typeof obj['schemaVersion'] === 'number' ? obj['schemaVersion'] : null,
    source: 'json',
  }
}

export function detectFromPython(info: PythonStaticInfo): DetectionResult {
  if (info.requirementsStatus === 'unparsed') {
    throw new Error(
      'requirements を静的に解析できませんでした。トップレベルのリテラル辞書として定義してください',
    )
  }
  const requirements = info.requirements ?? {}
  const metadata = info.metadata ?? {}
  const robotType = robotTypeFromPython(requirements)
  const rawApiLevel = requirements['apiLevel'] ?? metadata['apiLevel']
  const apiVersion = typeof rawApiLevel === 'string' ? rawApiLevel : null
  validateApiVersion(robotType, apiVersion)
  const profile: RobotProfile = robotType === 'OT-2 Standard' ? 'ot2' : 'flex'
  return {
    profile,
    robotType,
    apiVersion,
    schemaVersion: null,
    source: 'python',
  }
}

async function expandInputs(inputs: string[]): Promise<string[]> {
  const files: string[] = []
  async function visit(target: string): Promise<void> {
    let stat
    try {
      stat = await fs.stat(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`入力パスが見つかりません: ${target}`)
      }
      throw error
    }
    if (stat.isDirectory()) {
      const entries = await fs.readdir(target, { withFileTypes: true })
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        const child = path.join(target, entry.name)
        if (entry.isDirectory()) {
          await visit(child)
        } else if (entry.isFile()) {
          files.push(child)
        } else if (entry.isSymbolicLink()) {
          try {
            const targetStat = await fs.stat(child)
            if (targetStat.isFile()) files.push(child)
          } catch {
            // Broken symlinks are not protocol candidates.
          }
        }
      }
      return
    }
    if (stat.isFile()) files.push(target)
  }
  for (const input of inputs) {
    await visit(input)
  }
  return files
}

type Candidate =
  | { kind: 'json'; filePath: string; raw: string }
  | { kind: 'python'; filePath: string; source: string }

async function classifyFile(filePath: string): Promise<Candidate | null> {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.py') {
    const source = await fs.readFile(filePath, 'utf8')
    if (hasTopLevelRunFunction(source)) {
      return { kind: 'python', filePath, source }
    }
    return null
  }
  if (ext === '.json') {
    const raw = await fs.readFile(filePath, 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return null
    }
    if (typeof parsed !== 'object' || parsed === null) return null
    const obj = parsed as Record<string, unknown>
    if (typeof obj['schemaVersion'] === 'number' && Array.isArray(obj['commands'])) {
      return { kind: 'json', filePath, raw }
    }
    return null
  }
  return null
}

export async function detectRobotType(options: CliOptions): Promise<DetectionResult> {
  if (options.robotTypeOverride != null) {
    const profile = options.robotTypeOverride
    return {
      profile,
      robotType: robotTypeForProfile(profile),
      apiVersion: null,
      schemaVersion: null,
      source: 'override',
      message: `robotType を --robot-type ${profile} で上書きしました`,
    }
  }

  const files = await expandInputs(options.inputs)
  const candidates: Candidate[] = []
  for (const file of files) {
    const candidate = await classifyFile(file)
    if (candidate != null) candidates.push(candidate)
  }

  if (candidates.length === 0) {
    if (options.inputs.some((input) => input.toLowerCase().endsWith('.zip'))) {
      throw new Error(
        'zip プロトコルバンドルは自動判定に対応していません。--robot-type ot2|flex を指定してください。',
      )
    }
    throw new Error(
      'プロトコル候補が見つかりませんでした。--robot-type ot2|flex を指定してください。',
    )
  }
  if (candidates.length > 1) {
    const list = candidates.map((candidate) => `  - ${candidate.filePath}`).join('\n')
    throw new Error(
      `プロトコル候補が複数あります:\n${list}\n--robot-type ot2|flex で使用するプロファイルを指定してください。`,
    )
  }

  const candidate = candidates[0]!
  if (candidate.kind === 'json') {
    let parsed: unknown
    try {
      parsed = JSON.parse(candidate.raw)
    } catch {
      throw new Error(`JSON プロトコルの解析に失敗しました: ${candidate.filePath}`)
    }
    const result = detectFromJson(parsed)
    validateSchemaVersion(result.schemaVersion)
    return result
  }
  const info = extractPythonStaticInfo(candidate.source)
  return detectFromPython(info)
}
