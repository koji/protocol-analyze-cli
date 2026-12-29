import { createInterface } from 'node:readline/promises'
import type { RobotProfile } from '../types.js'

function askQuestion(
  rl: ReturnType<typeof createInterface>,
  prompt: string,
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false
    const onClose = () => {
      if (settled) return
      settled = true
      resolve(null)
    }
    rl.once('close', onClose)
    rl.question(prompt).then(
      (value) => {
        if (settled) return
        settled = true
        rl.off('close', onClose)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        resolve(null)
      },
    )
  })
}

export async function promptRobotProfile(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stderr,
): Promise<RobotProfile> {
  output.write('Select robotType\n' + '  1: ot2 (OT-2 Standard)\n' + '  2: flex (OT-3 Standard)\n')
  const rl = createInterface({ input, output })
  try {
    while (true) {
      const answer = await askQuestion(rl, 'Choice> ')
      if (answer === null) {
        throw new Error('robotType selection was cancelled. Specify --robot-type ot2|flex')
      }
      const normalized = answer.trim().toLowerCase()
      if (normalized === '1' || normalized === 'ot2' || normalized === 'ot-2') return 'ot2'
      if (
        normalized === '2' ||
        normalized === 'flex' ||
        normalized === 'ot-3' ||
        normalized === 'ot3'
      ) {
        return 'flex'
      }
      output.write('Enter 1 (ot2) or 2 (flex)\n')
    }
  } finally {
    rl.close()
  }
}

export async function promptOverwrite(
  filePath: string,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stderr,
): Promise<boolean> {
  output.write(`Output path already exists: ${filePath}\n`)
  const rl = createInterface({ input, output })
  try {
    const answer = await askQuestion(rl, 'Overwrite? [y/N] ')
    return answer !== null && /^y(es)?$/i.test(answer.trim())
  } finally {
    rl.close()
  }
}

export async function promptCleanCache(
  target: RobotProfile | 'all',
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stderr,
): Promise<boolean> {
  const prompt =
    target === 'all'
      ? 'Delete the entire analyzer cache? [y/N] '
      : `Delete the ${target} analyzer cache? [y/N] `
  const rl = createInterface({ input, output })
  try {
    const answer = await askQuestion(rl, prompt)
    return answer !== null && /^y(es)?$/i.test(answer.trim())
  } finally {
    rl.close()
  }
}
