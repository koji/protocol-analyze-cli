export type RobotProfile = 'flex' | 'ot2'

export interface AnalyzerSpec {
  profile: RobotProfile
  python: string
  packageName: 'opentrons'
  version: string
}

export interface CliOptions {
  inputs: string[]
  jsonOutput?: string
  humanJsonOutput?: string
  check: boolean
  rtpValues?: string
  rtpFiles?: string
  logOutput?: string
  logLevel?: string
  leaks: boolean
  leaksDebug: boolean
  flexPython?: string
  ot2Python?: string
  verbose?: boolean
}

export interface ReadyMarker {
  schemaVersion: 1
  profile: RobotProfile
  python: string
  packageName: string
  packageVersion: string
  createdAt: string
}
