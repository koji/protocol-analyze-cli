import type { AnalyzerSpec, RobotProfile } from './types.js'

export const ANALYZERS: Record<RobotProfile, AnalyzerSpec> = {
  flex: {
    profile: 'flex',
    python: '3.12',
    packageName: 'opentrons',
    version: '10.2.0',
  },
  ot2: {
    profile: 'ot2',
    python: '3.12',
    packageName: 'opentrons',
    version: '9.0.0',
  },
}
