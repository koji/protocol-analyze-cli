#!/usr/bin/env node
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { CommandCancelledError } from './provision.js'
import { runCli } from './cli/run.js'

export { runCli }
export { promptOverwrite, promptRobotProfile } from './cli/prompts.js'
export type { CliDeps } from './cli/deps.js'

function isDirectRun(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

async function main(): Promise<void> {
  try {
    const code = await runCli(process.argv.slice(2))
    process.exitCode = code
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = error instanceof CommandCancelledError ? (error.exitCode ?? 2) : 2
  }
}

if (isDirectRun()) {
  void main()
}
