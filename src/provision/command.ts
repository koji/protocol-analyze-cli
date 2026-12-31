import os from 'node:os'
import { spawn } from 'node:child_process'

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

export function signalExitCode(signal: NodeJS.Signals): number | null {
  const signals = os.constants.signals as Record<string, number | undefined>
  const code = signals[signal]
  return code === undefined ? null : 128 + code
}

export class CommandCancelledError extends Error {
  readonly signal: NodeJS.Signals
  readonly exitCode: number | null

  constructor(command: string, args: string[], signal: NodeJS.Signals) {
    super(`Command cancelled (${signal}): ${command} ${args.join(' ')}`)
    this.name = 'CommandCancelledError'
    this.signal = signal
    this.exitCode = signalExitCode(signal)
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
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      cleanup()
      if (receivedSignal !== null) {
        reject(new CommandCancelledError(command, args, receivedSignal))
        return
      }
      const exitCode = code ?? (signal !== null ? signalExitCode(signal) : null)
      if (exitCode === 0) {
        resolve({ stdout, stderr })
        return
      }
      const detail = (stderr.trim() || stdout.trim()).split('\n').slice(-20).join('\n')
      const exitInfo =
        signal !== null ? `${exitCode ?? 'unknown'}, ${signal}` : `${exitCode ?? 'unknown'}`
      reject(
        new Error(
          `${command} ${args.join(' ')} failed (exit ${exitInfo})` + (detail ? `: ${detail}` : ''),
        ),
      )
    })
  })

export async function findUv(
  runner: CommandRunner = runCommand,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const candidate = env['PROTOCOL_ANALYZE_UV_PATH'] ?? 'uv'
  try {
    await runner(candidate, ['--version'], { env })
    return candidate
  } catch (error) {
    if (error instanceof CommandCancelledError) throw error
    throw new Error(
      'uv was not found. Install it from https://docs.astral.sh/uv/ ' +
        'or set PROTOCOL_ANALYZE_UV_PATH to its executable path.',
    )
  }
}
