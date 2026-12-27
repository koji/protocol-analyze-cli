export interface Logger {
  info(message: string): void
  debug(message: string): void
}

export function createLogger(
  options: {
    verbose?: boolean
    write?: (chunk: string) => void
  } = {},
): Logger {
  const write =
    options.write ??
    ((chunk: string) => {
      process.stderr.write(chunk)
    })
  const verbose = options.verbose ?? false
  return {
    info(message: string) {
      write(`${message}\n`)
    },
    debug(message: string) {
      if (verbose) write(`${message}\n`)
    },
  }
}

export const logger: Logger = createLogger()
