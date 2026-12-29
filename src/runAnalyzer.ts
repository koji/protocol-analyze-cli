import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import type { Logger } from './logger.js'
import type { CliOptions } from './types.js'

export interface TempOutputs {
  jsonStdout: boolean
  jsonPath: string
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
  if (options.jsonOutput == null && !options.check) {
    throw new Error('Specify --json-output or --check')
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

  if (options.jsonOutput != null) args.push('--json-output', tempOutputs.jsonPath)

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
          `Could not start the Python analyzer (${displayLaunch(executable)}): ${error.message}`,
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

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function publishOutput(
  stagedPath: string,
  targetPath: string,
  overwriteAuthorized: boolean,
): Promise<void> {
  if (overwriteAuthorized) {
    await fs.rename(stagedPath, targetPath)
    return
  }
  try {
    await fs.link(stagedPath, targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(
        `Output path already exists: ${targetPath}. Use --overwrite to replace it or choose a different output path`,
      )
    }
    throw error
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
  let stagingDir: string | undefined

  try {
    let stagedJsonPath = path.join(tempDir, 'analysis.json')
    let targetPath: string | undefined
    if (options.jsonOutput !== undefined && options.jsonOutput !== '-') {
      targetPath = options.jsonOutput
      stagingDir = await fs.mkdtemp(
        path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.tmp-`),
      )
      stagedJsonPath = path.join(stagingDir, 'analysis.json')
    }
    const tempOutputs: TempOutputs = {
      jsonStdout: options.jsonOutput === '-',
      jsonPath: stagedJsonPath,
    }
    const args = buildAnalyzerArgs(options, tempOutputs)
    logger.debug(`exec: ${displayLaunch(python)} ${args.join(' ')}`)
    const code = await spawnAndPipeToStderr(python, args, io, options.leaksDebug === true)
    if (tempOutputs.jsonStdout) {
      const copiedJson = await copyIfExists(tempOutputs.jsonPath, io)
      if (code === 0 && !copiedJson) {
        throw new Error(
          'The analyzer succeeded but did not produce JSON output for --json-output -',
        )
      }
    } else if (targetPath !== undefined && (await fileExists(stagedJsonPath))) {
      await publishOutput(stagedJsonPath, targetPath, options.overwrite === true)
    }
    return code
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true })
    if (stagingDir !== undefined) {
      await fs.rm(stagingDir, { recursive: true, force: true })
    }
  }
}
