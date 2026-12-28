export type StaticSectionStatus = 'missing' | 'parsed' | 'unparsed'

export interface PythonStaticInfo {
  metadata: Record<string, unknown> | null
  requirements: Record<string, unknown> | null
  metadataStatus: StaticSectionStatus
  requirementsStatus: StaticSectionStatus
}

type AssignmentName = keyof PythonStaticInfo

class ParseError extends Error {}

interface AssignmentSite {
  name: AssignmentName
  valueStart: number
}

function isIdentifierStart(ch: string): boolean {
  return /[A-Za-z_]/.test(ch)
}

function isIdentifierPart(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch)
}

function toPropertyKey(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (value === null) return 'None'
  throw new ParseError('unsupported dict key')
}

class LiteralParser {
  private readonly source: string
  private pos: number

  constructor(source: string, start: number) {
    this.source = source
    this.pos = start
  }

  private peek(offset = 0): string {
    return this.source.charAt(this.pos + offset)
  }

  private eof(): boolean {
    return this.pos >= this.source.length
  }

  private skipTrivia(): void {
    while (!this.eof()) {
      const ch = this.peek()
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
        this.pos++
        continue
      }
      if (ch === '#') {
        while (!this.eof() && this.peek() !== '\n') this.pos++
        continue
      }
      if (ch === '\\') {
        if (this.peek(1) === '\n') {
          this.pos += 2
          continue
        }
        if (this.peek(1) === '\r' && this.peek(2) === '\n') {
          this.pos += 3
          continue
        }
      }
      break
    }
  }

  parseValue(): unknown {
    this.skipTrivia()
    const ch = this.peek()
    if (ch === '') throw new ParseError('unexpected end of input')
    if (ch === '{') return this.parseDict()
    if (ch === '[') return this.parseList()
    if (ch === '(') return this.parseParen()
    if (ch === '"' || ch === "'") return this.parseString('')
    if (ch === '-' || ch === '+' || ch === '.' || (ch >= '0' && ch <= '9')) {
      return this.parseNumber()
    }
    if (isIdentifierStart(ch)) {
      const start = this.pos
      while (!this.eof() && isIdentifierPart(this.peek())) this.pos++
      const word = this.source.slice(start, this.pos)
      if (word === 'True') return true
      if (word === 'False') return false
      if (word === 'None') return null
      const next = this.peek()
      if ((next === '"' || next === "'") && /^[rRuUbBfF]{1,2}$/.test(word)) {
        return this.parseString(word)
      }
      throw new ParseError(`non-literal name: ${word}`)
    }
    throw new ParseError(`unexpected character: ${ch}`)
  }

  private parseDict(): Record<string, unknown> {
    this.pos++ // {
    const out: Record<string, unknown> = {}
    this.skipTrivia()
    if (this.peek() === '}') {
      this.pos++
      return out
    }
    while (true) {
      const key = toPropertyKey(this.parseValue())
      this.skipTrivia()
      if (this.peek() !== ':') throw new ParseError('expected ":"')
      this.pos++
      const value = this.parseValue()
      Object.defineProperty(out, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
      this.skipTrivia()
      const ch = this.peek()
      if (ch === ',') {
        this.pos++
        this.skipTrivia()
        if (this.peek() === '}') {
          this.pos++
          break
        }
        continue
      }
      if (ch === '}') {
        this.pos++
        break
      }
      throw new ParseError('expected "," or "}"')
    }
    return out
  }

  private parseList(): unknown[] {
    this.pos++ // [
    const out: unknown[] = []
    this.skipTrivia()
    if (this.peek() === ']') {
      this.pos++
      return out
    }
    while (true) {
      out.push(this.parseValue())
      this.skipTrivia()
      const ch = this.peek()
      if (ch === ',') {
        this.pos++
        this.skipTrivia()
        if (this.peek() === ']') {
          this.pos++
          break
        }
        continue
      }
      if (ch === ']') {
        this.pos++
        break
      }
      throw new ParseError('expected "," or "]"')
    }
    return out
  }

  private parseParen(): unknown {
    this.pos++ // (
    this.skipTrivia()
    if (this.peek() === ')') {
      this.pos++
      return []
    }
    const first = this.parseValue()
    this.skipTrivia()
    if (this.peek() === ',') {
      const out: unknown[] = [first]
      this.pos++
      this.skipTrivia()
      if (this.peek() === ')') {
        this.pos++
        return out
      }
      while (true) {
        out.push(this.parseValue())
        this.skipTrivia()
        const ch = this.peek()
        if (ch === ',') {
          this.pos++
          this.skipTrivia()
          if (this.peek() === ')') {
            this.pos++
            break
          }
          continue
        }
        if (ch === ')') {
          this.pos++
          break
        }
        throw new ParseError('expected "," or ")"')
      }
      return out
    }
    if (this.peek() === ')') {
      this.pos++
      return first
    }
    throw new ParseError('expected ")"')
  }

  private parseString(prefix: string): string {
    if (/f/i.test(prefix) || /b/i.test(prefix)) {
      throw new ParseError(`unsupported string prefix: ${prefix}`)
    }
    const raw = /r/i.test(prefix)
    const quote = this.peek()
    const triple = this.peek(1) === quote && this.peek(2) === quote
    this.pos += triple ? 3 : 1
    let result = ''
    while (true) {
      if (this.eof()) throw new ParseError('unterminated string')
      const ch = this.peek()
      if (triple) {
        if (ch === quote && this.peek(1) === quote && this.peek(2) === quote) {
          this.pos += 3
          break
        }
      } else {
        if (ch === quote) {
          this.pos++
          break
        }
        if (ch === '\n' || ch === '\r') throw new ParseError('newline in string')
      }
      if (ch === '\\') {
        if (raw) {
          const next = this.peek(1)
          if (next === quote || next === '\\') {
            result += '\\' + next
            this.pos += 2
            continue
          }
          result += '\\'
          this.pos++
          continue
        }
        this.pos++
        if (this.eof()) throw new ParseError('unterminated escape')
        const esc = this.peek()
        this.pos++
        switch (esc) {
          case '\n':
            break
          case '\r':
            if (this.peek() === '\n') this.pos++
            break
          case 'n':
            result += '\n'
            break
          case 't':
            result += '\t'
            break
          case 'r':
            result += '\r'
            break
          case 'b':
            result += '\b'
            break
          case 'f':
            result += '\f'
            break
          case 'v':
            result += '\v'
            break
          case 'a':
            result += '\x07'
            break
          case '0':
            result += '\0'
            break
          case '\\':
            result += '\\'
            break
          case "'":
            result += "'"
            break
          case '"':
            result += '"'
            break
          case 'x':
            result += this.parseHexEscape(2, false)
            break
          case 'u':
            result += this.parseHexEscape(4, true)
            break
          case 'U':
            result += this.parseHexEscape(8, true)
            break
          default:
            result += '\\' + esc
        }
        continue
      }
      result += ch
      this.pos++
    }
    return result
  }

  private parseHexEscape(length: number, codePoint: boolean): string {
    const hex = this.source.slice(this.pos, this.pos + length)
    if (hex.length !== length || !/^[0-9a-fA-F]+$/.test(hex)) {
      throw new ParseError('invalid hex escape')
    }
    this.pos += length
    const code = Number.parseInt(hex, 16)
    if (!codePoint || code <= 0xffff) return String.fromCharCode(code)
    if (code > 0x10ffff) throw new ParseError('invalid code point')
    return String.fromCodePoint(code)
  }

  private parseNumber(): number {
    const start = this.pos
    while (!this.eof()) {
      const ch = this.peek()
      if (/[0-9a-zA-Z_.+-]/.test(ch)) {
        this.pos++
        continue
      }
      break
    }
    const token = this.source.slice(start, this.pos)
    const cleaned = token.replace(/_/g, '')
    const sign = cleaned.startsWith('-') ? -1 : 1
    const digits = cleaned.replace(/^[+-]/, '')
    if (/^0[xX][0-9a-fA-F]+$/.test(digits)) return sign * Number.parseInt(digits.slice(2), 16)
    if (/^0[oO][0-7]+$/.test(digits)) return sign * Number.parseInt(digits.slice(2), 8)
    if (/^0[bB][01]+$/.test(digits)) return sign * Number.parseInt(digits.slice(2), 2)
    if (/^[+-]?\d+$/.test(cleaned)) return Number(cleaned)
    if (/^[+-]?(?:(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?)$/.test(cleaned)) {
      return Number(cleaned)
    }
    throw new ParseError(`invalid number: ${token}`)
  }

  ensureStatementEnd(): void {
    while (!this.eof() && (this.peek() === ' ' || this.peek() === '\t')) this.pos++
    if (this.peek() === '#') {
      while (!this.eof() && this.peek() !== '\n') this.pos++
    }
    if (this.eof()) return
    const ch = this.peek()
    if (ch === '\n' || ch === '\r' || ch === ';') return
    throw new ParseError(`unexpected trailing token: ${ch}`)
  }
}

function skipString(source: string, start: number): number {
  const quote = source.charAt(start)
  const triple = source.charAt(start + 1) === quote && source.charAt(start + 2) === quote
  let i = start + (triple ? 3 : 1)
  while (i < source.length) {
    const ch = source.charAt(i)
    if (ch === '\\') {
      i += 2
      continue
    }
    if (triple) {
      if (ch === quote && source.charAt(i + 1) === quote && source.charAt(i + 2) === quote) {
        return i + 3
      }
      i++
      continue
    }
    if (ch === quote) return i + 1
    if (ch === '\n') return i
    i++
  }
  return i
}

function skipAnnotation(source: string, start: number): number {
  let i = start
  let depth = 0
  while (i < source.length) {
    const ch = source.charAt(i)
    if (ch === '"' || ch === "'") {
      i = skipString(source, i)
      continue
    }
    if (ch === '#') return -1
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++
      i++
      continue
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return -1
      depth--
      i++
      continue
    }
    if (ch === '\n' || ch === '\r') {
      if (depth === 0) return -1
      i++
      continue
    }
    if (depth === 0 && ch === '=') {
      if (source.charAt(i + 1) === '=') return -1
      return i
    }
    i++
  }
  return -1
}

const COMPOUND_KEYWORDS = new Set([
  'if',
  'elif',
  'else',
  'for',
  'while',
  'try',
  'except',
  'finally',
  'with',
  'def',
  'class',
  'match',
  'case',
  'async',
])

function findAssignmentSites(source: string): AssignmentSite[] {
  const sites: AssignmentSite[] = []
  let i = 0
  let depth = 0
  let statementStart = true
  let atLineStart = true
  let indent = 0
  let lineCompoundHeader = false
  let inInlineSuite = false
  while (i < source.length) {
    const ch = source.charAt(i)
    if (ch === '#') {
      i++
      while (i < source.length && source.charAt(i) !== '\n') i++
      continue
    }
    if (ch === '"' || ch === "'") {
      i = skipString(source, i)
      statementStart = false
      atLineStart = false
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++
      i++
      statementStart = false
      atLineStart = false
      continue
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0) depth--
      i++
      statementStart = false
      atLineStart = false
      continue
    }
    if (ch === '\n') {
      i++
      if (depth === 0) {
        statementStart = true
        atLineStart = true
        indent = 0
        lineCompoundHeader = false
        inInlineSuite = false
      } else {
        statementStart = false
        atLineStart = false
      }
      continue
    }
    if (ch === '\r') {
      i++
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      if (atLineStart) indent++
      i++
      continue
    }
    if (ch === ':' && depth === 0 && lineCompoundHeader) {
      inInlineSuite = true
      i++
      atLineStart = false
      continue
    }
    if (ch === ';') {
      i++
      if (depth === 0 && !inInlineSuite && !lineCompoundHeader) statementStart = true
      atLineStart = false
      continue
    }
    if (depth === 0 && statementStart && indent === 0 && isIdentifierStart(ch)) {
      const start = i
      while (i < source.length && isIdentifierPart(source.charAt(i))) i++
      const ident = source.slice(start, i)
      if (atLineStart && COMPOUND_KEYWORDS.has(ident)) lineCompoundHeader = true
      if (ident === 'metadata' || ident === 'requirements') {
        let j = i
        while (j < source.length && (source.charAt(j) === ' ' || source.charAt(j) === '\t')) j++
        if (source.charAt(j) === ':' && source.charAt(j + 1) !== '=') {
          j = skipAnnotation(source, j + 1)
        }
        if (j >= 0) {
          while (j < source.length && (source.charAt(j) === ' ' || source.charAt(j) === '\t')) j++
          if (source.charAt(j) === '=' && source.charAt(j + 1) !== '=') {
            let k = j + 1
            while (k < source.length && (source.charAt(k) === ' ' || source.charAt(k) === '\t')) k++
            sites.push({ name: ident, valueStart: k })
            i = j + 1
          }
        }
      }
      statementStart = false
      atLineStart = false
      continue
    }
    statementStart = false
    atLineStart = false
    i++
  }
  return sites
}

function parseLiteralAt(
  source: string,
  start: number,
): { ok: true; value: unknown } | { ok: false } {
  try {
    const parser = new LiteralParser(source, start)
    const value = parser.parseValue()
    parser.ensureStatementEnd()
    return { ok: true, value }
  } catch (error) {
    if (error instanceof ParseError) return { ok: false }
    throw error
  }
}

export function hasTopLevelRunFunction(source: string): boolean {
  let i = 0
  let depth = 0
  let atLineStart = true
  let indent = 0
  while (i < source.length) {
    const ch = source.charAt(i)
    if (ch === '#') {
      i++
      while (i < source.length && source.charAt(i) !== '\n') i++
      continue
    }
    if (ch === '"' || ch === "'") {
      i = skipString(source, i)
      atLineStart = false
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++
      i++
      atLineStart = false
      continue
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0) depth--
      i++
      atLineStart = false
      continue
    }
    if (ch === '\n') {
      i++
      if (depth === 0) {
        atLineStart = true
        indent = 0
      } else {
        atLineStart = false
      }
      continue
    }
    if (ch === '\r') {
      i++
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      if (atLineStart) indent++
      i++
      continue
    }
    if (depth === 0 && atLineStart && indent === 0 && isIdentifierStart(ch)) {
      const start = i
      while (i < source.length && isIdentifierPart(source.charAt(i))) i++
      const word = source.slice(start, i)
      if (word === 'def') {
        let j = i
        while (j < source.length && (source.charAt(j) === ' ' || source.charAt(j) === '\t')) j++
        if (source.startsWith('run', j) && !isIdentifierPart(source.charAt(j + 3))) {
          let k = j + 3
          while (k < source.length && (source.charAt(k) === ' ' || source.charAt(k) === '\t')) k++
          if (source.charAt(k) === '(') return true
        }
      }
      atLineStart = false
      continue
    }
    atLineStart = false
    i++
  }
  return false
}

export function extractPythonStaticInfo(source: string): PythonStaticInfo {
  const info: PythonStaticInfo = {
    metadata: null,
    requirements: null,
    metadataStatus: 'missing',
    requirementsStatus: 'missing',
  }
  for (const site of findAssignmentSites(source)) {
    const parsed = parseLiteralAt(source, site.valueStart)
    const value =
      parsed.ok &&
      typeof parsed.value === 'object' &&
      parsed.value !== null &&
      !Array.isArray(parsed.value)
        ? (parsed.value as Record<string, unknown>)
        : null
    const status: StaticSectionStatus = value === null ? 'unparsed' : 'parsed'
    if (site.name === 'metadata') {
      info.metadata = value
      info.metadataStatus = status
    } else {
      info.requirements = value
      info.requirementsStatus = status
    }
  }
  return info
}
