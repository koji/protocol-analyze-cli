import { constants as fsConstants } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AnalyzerSpec, RobotProfile } from '../types.js'

export function cacheRoot(): string {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Caches', 'protocol-analyze')
  }
  if (process.platform === 'win32') {
    return path.join(
      process.env['LOCALAPPDATA'] ?? path.join(os.homedir(), 'AppData', 'Local'),
      'protocol-analyze',
      'Cache',
    )
  }
  return path.join(
    process.env['XDG_CACHE_HOME'] ?? path.join(os.homedir(), '.cache'),
    'protocol-analyze',
  )
}

export function profileDirName(spec: AnalyzerSpec): string {
  const platform = `${process.platform}-${process.arch}`
  return `${spec.profile}-${spec.packageName}-${spec.version}-py${spec.python}-${platform}`
}

export function pythonBinary(venvDir: string): string {
  return process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python')
}

export function lockPathForProfile(base: string, profile: RobotProfile): string {
  return path.join(base, 'locks', `${profile}.lock`)
}

export function leaseDirForProfile(base: string, profile: RobotProfile): string {
  return path.join(base, 'leases', profile)
}

export async function validatePythonExecutable(pythonPath: string): Promise<string> {
  const resolvedPath = path.resolve(pythonPath)
  try {
    const stat = await fs.stat(resolvedPath)
    if (!stat.isFile()) throw new Error('not a file')
    await fs.access(resolvedPath, fsConstants.X_OK)
    return resolvedPath
  } catch {
    throw new Error(
      `The specified Python executable was not found or is not executable: ${pythonPath}`,
    )
  }
}
