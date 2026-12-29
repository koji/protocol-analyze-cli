import type { AnalyzerSpec, RobotProfile } from './types.js'

const PYTHON_VERSION = '3.12'
const PACKAGE_NAME = 'opentrons'

export const ANALYZERS: Record<RobotProfile, AnalyzerSpec> = {
  flex: {
    profile: 'flex',
    python: PYTHON_VERSION,
    packageName: PACKAGE_NAME,
    version: '10.2.0',
  },
  ot2: {
    profile: 'ot2',
    python: PYTHON_VERSION,
    packageName: PACKAGE_NAME,
    version: '9.0.0',
  },
}
