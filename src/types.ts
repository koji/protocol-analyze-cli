export type RobotProfile = 'flex' | 'ot2'
export type RobotType = 'OT-2 Standard' | 'OT-3 Standard'

export interface AnalyzerSpec {
  profile: RobotProfile
  python: string
  packageName: 'opentrons'
  version: string
}

export interface DetectionResult {
  profile: RobotProfile
  robotType: RobotType
  apiVersion: string | null
  schemaVersion: number | null
  source: 'override' | 'json' | 'python'
  message?: string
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
  robotTypeOverride?: RobotProfile
  flexPython?: string
  ot2Python?: string
  mainFile?: string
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
