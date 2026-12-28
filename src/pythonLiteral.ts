export type StaticSectionStatus = 'missing' | 'parsed' | 'unparsed'

export interface PythonStaticInfo {
  metadata: Record<string, unknown> | null
  requirements: Record<string, unknown> | null
  metadataStatus: StaticSectionStatus
  requirementsStatus: StaticSectionStatus
}

type SectionName = 'metadata' | 'requirements'

class ParseError extends Error {}

type StaticEvent =
  | { kind: 'assign'; name: SectionName; valueStart: number }
  | {
      kind: 'subscript-assign'
      name: SectionName
      keyStart: number
      keyEnd: number
      valueStart: number
    }
  | { kind: 'augment'; name: SectionName; operator: string; valueStart: number }
  | { kind: 'mutation'; name: SectionName }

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

  parseSubscriptKey(closingIndex: number): unknown {
    const value = this.parseValue()
    this.skipTrivia()
    if (this.pos !== closingIndex || this.peek() !== ']') {
      throw new ParseError('unsupported subscript key')
    }
    return value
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

const MUTATING_METHODS = new Set([
  'update',
  'setdefault',
  'pop',
  'popitem',
  'clear',
  '__setitem__',
  '__delitem__',
])

function isSectionName(name: string): name is SectionName {
  return name === 'metadata' || name === 'requirements'
}

function skipHorizontalWhitespace(source: string, start: number): number {
  let i = start
  while (i < source.length && (source.charAt(i) === ' ' || source.charAt(i) === '\t')) i++
  return i
}

function augmentedAssignOperator(source: string, start: number): string | null {
  const three = source.slice(start, start + 3)
  if (three === '//=' || three === '**=' || three === '<<=' || three === '>>=') return three
  const two = source.slice(start, start + 2)
  if (
    two === '+=' ||
    two === '-=' ||
    two === '*=' ||
    two === '/=' ||
    two === '%=' ||
    two === '&=' ||
    two === '|=' ||
    two === '^=' ||
    two === '@='
  ) {
    return two
  }
  return null
}

function scanBracketEnd(source: string, openIndex: number): number {
  let depth = 0
  let i = openIndex
  while (i < source.length) {
    const ch = source.charAt(i)
    if (ch === '#') {
      i++
      while (i < source.length && source.charAt(i) !== '\n') i++
      continue
    }
    if (ch === '"' || ch === "'") {
      i = skipString(source, i)
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++
      i++
      continue
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      i++
      if (depth === 0) return i
      continue
    }
    i++
  }
  return -1
}

function findStaticEvents(source: string): StaticEvent[] {
  const events: StaticEvent[] = []
  const blocks: Array<{ indent: number; kind: 'def' | 'class' | 'control' }> = []
  let i = 0
  let depth = 0
  let statementStart = true
  let atLineStart = true
  let indent = 0
  let lineCompoundHeader = false
  let inInlineSuite = false
  while (i < source.length) {
    const ch = source.charAt(i)
    if (
      atLineStart &&
      depth === 0 &&
      ch !== ' ' &&
      ch !== '\t' &&
      ch !== '\f' &&
      ch !== '\v' &&
      ch !== '\n' &&
      ch !== '\r' &&
      ch !== '#'
    ) {
      while (blocks.length > 0 && blocks[blocks.length - 1]!.indent >= indent) blocks.pop()
    }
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
    if (depth === 0 && statementStart && isIdentifierStart(ch)) {
      const inModuleControlFlow =
        indent > 0 &&
        blocks.length > 0 &&
        !blocks.some((block) => block.kind === 'def' || block.kind === 'class')
      if (indent === 0 || inModuleControlFlow) {
        const start = i
        while (i < source.length && isIdentifierPart(source.charAt(i))) i++
        const ident = source.slice(start, i)
        const recordEvent = (event: StaticEvent): void => {
          if (inModuleControlFlow && event.kind !== 'mutation') {
            events.push({ kind: 'mutation', name: event.name })
          } else {
            events.push(event)
          }
        }
        if (atLineStart && COMPOUND_KEYWORDS.has(ident)) {
          lineCompoundHeader = true
          if (ident === 'def') {
            blocks.push({ indent, kind: 'def' })
          } else if (ident === 'class') {
            blocks.push({ indent, kind: 'class' })
          } else if (ident === 'async') {
            const nextStart = skipHorizontalWhitespace(source, i)
            let nextEnd = nextStart
            while (nextEnd < source.length && isIdentifierPart(source.charAt(nextEnd))) nextEnd++
            blocks.push({
              indent,
              kind: source.slice(nextStart, nextEnd) === 'def' ? 'def' : 'control',
            })
          } else {
            blocks.push({ indent, kind: 'control' })
          }
        }
        if (ident === 'del') {
          const nameStart = skipHorizontalWhitespace(source, i)
          let nameEnd = nameStart
          while (nameEnd < source.length && isIdentifierPart(source.charAt(nameEnd))) nameEnd++
          const name = source.slice(nameStart, nameEnd)
          if (isSectionName(name)) {
            recordEvent({ kind: 'mutation', name })
            i = nameEnd
          }
        } else if (isSectionName(ident)) {
          const j = skipHorizontalWhitespace(source, i)
          const chAtJ = source.charAt(j)
          if (chAtJ === '[') {
            const afterBracket = scanBracketEnd(source, j)
            if (afterBracket === -1) {
              recordEvent({ kind: 'mutation', name: ident })
            } else {
              const after = skipHorizontalWhitespace(source, afterBracket)
              if (source.charAt(after) === '=' && source.charAt(after + 1) !== '=') {
                recordEvent({
                  kind: 'subscript-assign',
                  name: ident,
                  keyStart: j + 1,
                  keyEnd: afterBracket - 1,
                  valueStart: skipHorizontalWhitespace(source, after + 1),
                })
                i = after + 1
              } else {
                const operator = augmentedAssignOperator(source, after)
                if (operator !== null) {
                  recordEvent({ kind: 'mutation', name: ident })
                  i = after + operator.length
                } else if (source.charAt(after) === '.') {
                  recordEvent({ kind: 'mutation', name: ident })
                }
              }
            }
          } else if (chAtJ === '.') {
            const methodStart = skipHorizontalWhitespace(source, j + 1)
            let methodEnd = methodStart
            while (methodEnd < source.length && isIdentifierPart(source.charAt(methodEnd))) {
              methodEnd++
            }
            const method = source.slice(methodStart, methodEnd)
            if (MUTATING_METHODS.has(method)) recordEvent({ kind: 'mutation', name: ident })
          } else if (chAtJ === ':' && source.charAt(j + 1) !== '=') {
            const equalsIndex = skipAnnotation(source, j + 1)
            if (equalsIndex !== -1) {
              const p = skipHorizontalWhitespace(source, equalsIndex)
              if (source.charAt(p) === '=' && source.charAt(p + 1) !== '=') {
                recordEvent({
                  kind: 'assign',
                  name: ident,
                  valueStart: skipHorizontalWhitespace(source, p + 1),
                })
                i = p + 1
              }
            }
          } else if (chAtJ === '=' && source.charAt(j + 1) !== '=') {
            recordEvent({
              kind: 'assign',
              name: ident,
              valueStart: skipHorizontalWhitespace(source, j + 1),
            })
            i = j + 1
          } else {
            const operator = augmentedAssignOperator(source, j)
            if (operator !== null) {
              recordEvent({
                kind: 'augment',
                name: ident,
                operator,
                valueStart: skipHorizontalWhitespace(source, j + operator.length),
              })
              i = j + operator.length
            }
          }
        }
        statementStart = false
        atLineStart = false
        continue
      }
    }
    statementStart = false
    atLineStart = false
    i++
  }
  return events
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

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

function setSectionUnparsed(info: PythonStaticInfo, name: SectionName): void {
  info[name] = null
  if (name === 'metadata') info.metadataStatus = 'unparsed'
  else info.requirementsStatus = 'unparsed'
}

function setSectionResult(
  info: PythonStaticInfo,
  name: SectionName,
  value: Record<string, unknown> | null,
): void {
  info[name] = value
  if (name === 'metadata') info.metadataStatus = value === null ? 'unparsed' : 'parsed'
  else info.requirementsStatus = value === null ? 'unparsed' : 'parsed'
}

function applySubscriptAssign(source: string, info: PythonStaticInfo, event: StaticEvent): void {
  if (event.kind !== 'subscript-assign') return
  const target = info[event.name]
  if (target === null) {
    setSectionUnparsed(info, event.name)
    return
  }
  try {
    const keyParser = new LiteralParser(source, event.keyStart)
    const key = toPropertyKey(keyParser.parseSubscriptKey(event.keyEnd))
    const parsed = parseLiteralAt(source, event.valueStart)
    if (!parsed.ok) {
      setSectionUnparsed(info, event.name)
      return
    }
    setOwnProperty(target, key, parsed.value)
  } catch (error) {
    if (!(error instanceof ParseError)) throw error
    setSectionUnparsed(info, event.name)
  }
}

function applyAugment(source: string, info: PythonStaticInfo, event: StaticEvent): void {
  if (event.kind !== 'augment') return
  const target = info[event.name]
  if (target === null || event.operator !== '|=') {
    setSectionUnparsed(info, event.name)
    return
  }
  const parsed = parseLiteralAt(source, event.valueStart)
  if (
    !parsed.ok ||
    typeof parsed.value !== 'object' ||
    parsed.value === null ||
    Array.isArray(parsed.value)
  ) {
    setSectionUnparsed(info, event.name)
    return
  }
  for (const [key, value] of Object.entries(parsed.value as Record<string, unknown>)) {
    setOwnProperty(target, key, value)
  }
}

export function extractPythonStaticInfo(source: string): PythonStaticInfo {
  const info: PythonStaticInfo = {
    metadata: null,
    requirements: null,
    metadataStatus: 'missing',
    requirementsStatus: 'missing',
  }
  for (const event of findStaticEvents(source)) {
    if (event.kind === 'assign') {
      const parsed = parseLiteralAt(source, event.valueStart)
      const value =
        parsed.ok &&
        typeof parsed.value === 'object' &&
        parsed.value !== null &&
        !Array.isArray(parsed.value)
          ? (parsed.value as Record<string, unknown>)
          : null
      setSectionResult(info, event.name, value)
    } else if (event.kind === 'subscript-assign') {
      applySubscriptAssign(source, info, event)
    } else if (event.kind === 'augment') {
      applyAugment(source, info, event)
    } else {
      setSectionUnparsed(info, event.name)
    }
  }
  return info
}
