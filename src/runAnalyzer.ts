import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import type { Logger } from './logger.js'
import type { CliOptions } from './types.js'

export interface TempOutputs {
  jsonStdout: boolean
  humanStdout: boolean
  jsonPath: string
  humanPath: string
}

export interface AnalyzerIO {
  writeStdout(chunk: Buffer | string): void
  writeStderr(chunk: Buffer | string): void
}

export interface AnalyzerLaunch {
  command: string
  argsPrefix?: string[]
}

export type AnalyzerExecutable = string | AnalyzerLaunch

function normalizeLaunch(executable: AnalyzerExecutable): {
  command: string
  argsPrefix: string[]
} {
  if (typeof executable === 'string') return { command: executable, argsPrefix: [] }
  return { command: executable.command, argsPrefix: executable.argsPrefix ?? [] }
}

function displayLaunch(executable: AnalyzerExecutable): string {
  const launch = normalizeLaunch(executable)
  return [launch.command, ...launch.argsPrefix].join(' ')
}

const defaultIO: AnalyzerIO = {
  writeStdout(chunk) {
    process.stdout.write(chunk)
  },
  writeStderr(chunk) {
    process.stderr.write(chunk)
  },
}

export function validateAnalyzerOptions(options: CliOptions): void {
  if (options.jsonOutput === '-' && options.humanJsonOutput === '-') {
    throw new Error('--json-output と --human-json-output を同時に - にすることはできません')
  }
  if (options.jsonOutput == null && options.humanJsonOutput == null && !options.check) {
    throw new Error('--json-output、--human-json-output、または --check を指定してください')
  }
}

export function buildAnalyzerArgs(options: CliOptions, tempOutputs: TempOutputs): string[] {
  const args: string[] = ['-m', 'opentrons.cli', 'analyze']

  if (options.check) args.push('--check')
  if (options.rtpValues != null) args.push('--rtp-values', options.rtpValues)
  if (options.rtpFiles != null) args.push('--rtp-files', options.rtpFiles)
  if (options.logOutput != null) args.push('--log-output', options.logOutput)
  if (options.logLevel != null) args.push('--log-level', options.logLevel)
  if (options.leaks) args.push('--leaks')
  if (options.leaksDebug) args.push('--leaks-debug')

  const jsonTarget = tempOutputs.jsonStdout ? tempOutputs.jsonPath : options.jsonOutput
  if (jsonTarget != null) args.push('--json-output', jsonTarget)

  const humanTarget = tempOutputs.humanStdout ? tempOutputs.humanPath : options.humanJsonOutput
  if (humanTarget != null) args.push('--human-json-output', humanTarget)

  args.push('--', ...options.inputs)
  return args
}

function exitCodeForSignal(signal: NodeJS.Signals): number {
  const signals = os.constants.signals as Record<string, number | undefined>
  return 128 + (signals[signal] ?? 0)
}

export function analyzerStdio(inheritStdin: boolean): ['inherit' | 'ignore', 'pipe', 'pipe'] {
  return [inheritStdin ? 'inherit' : 'ignore', 'pipe', 'pipe']
}

function spawnAndPipeToStderr(
  executable: AnalyzerExecutable,
  args: string[],
  io: AnalyzerIO,
  inheritStdin: boolean,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const launch = normalizeLaunch(executable)
    const child = spawn(launch.command, [...launch.argsPrefix, ...args], {
      stdio: analyzerStdio(inheritStdin),
    })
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

    child.stdout?.on('data', (chunk: Buffer) => {
      io.writeStderr(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      io.writeStderr(chunk)
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(
        new Error(
          `Python analyzer を起動できません (${displayLaunch(executable)}): ${error.message}`,
        ),
      )
    })
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      cleanup()
      if (receivedSignal != null) {
        resolve(exitCodeForSignal(receivedSignal))
        return
      }
      if (signal != null) {
        resolve(exitCodeForSignal(signal))
        return
      }
      resolve(code ?? 1)
    })
  })
}

async function copyIfExists(filePath: string, io: AnalyzerIO): Promise<boolean> {
  try {
    const data = await fs.readFile(filePath)
    io.writeStdout(data)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return false
  }
}

export async function runAnalyzer(
  python: AnalyzerExecutable,
  options: CliOptions,
  logger: Logger,
  io: AnalyzerIO = defaultIO,
): Promise<number> {
  validateAnalyzerOptions(options)
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'protocol-analyze-'))
  const tempOutputs: TempOutputs = {
    jsonStdout: options.jsonOutput === '-',
    humanStdout: options.humanJsonOutput === '-',
    jsonPath: path.join(tempDir, 'analysis.json'),
    humanPath: path.join(tempDir, 'analysis.human.json'),
  }

  try {
    const args = buildAnalyzerArgs(options, tempOutputs)
    logger.debug(`exec: ${displayLaunch(python)} ${args.join(' ')}`)
    const code = await spawnAndPipeToStderr(python, args, io, options.leaksDebug === true)
    const copiedJson = tempOutputs.jsonStdout ? await copyIfExists(tempOutputs.jsonPath, io) : false
    const copiedHuman = tempOutputs.humanStdout
      ? await copyIfExists(tempOutputs.humanPath, io)
      : false
    if (code === 0) {
      if (tempOutputs.jsonStdout && !copiedJson) {
        throw new Error(
          'analyzer は成功しましたが --json-output - の JSON 出力が生成されませんでした',
        )
      }
      if (tempOutputs.humanStdout && !copiedHuman) {
        throw new Error(
          'analyzer は成功しましたが --human-json-output - の JSON 出力が生成されませんでした',
        )
      }
    }
    return code
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true })
  }
}
