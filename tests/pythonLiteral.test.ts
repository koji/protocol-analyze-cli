import { describe, expect, it } from 'vitest'
import { extractPythonStaticInfo } from '../src/pythonLiteral.js'

describe('extractPythonStaticInfo', () => {
  it('parses metadata and requirements literal dictionaries', () => {
    const source = String.raw`
from opentrons import protocol_api

metadata = {
    "protocolName": 'Test \'quoted\'',
    "author": "A\nB",
    # comment inside a dict
    "nested": {
        "list": [1, 2.5, -3, True, False, None,],
        "tuple": (1, 2),
        "single": (42,),
    },
    "empty": {},
}
requirements = {
    "robotType": "Flex",
    "apiLevel": "2.15",
}
`
    const info = extractPythonStaticInfo(source)
    expect(info.metadata).toEqual({
      protocolName: "Test 'quoted'",
      author: 'A\nB',
      nested: {
        list: [1, 2.5, -3, true, false, null],
        tuple: [1, 2],
        single: [42],
      },
      empty: {},
    })
    expect(info.requirements).toEqual({ robotType: 'Flex', apiLevel: '2.15' })
  })

  it('accepts trailing commas, comments, and numbers in all supported forms', () => {
    const source = String.raw`
metadata = {
    "a": 0,
    "b": 123,
    "c": 4.5,
    "d": .5,
    "e": 5.,
    "f": 1e3,
    "g": -2.5,
    "h": 1_000,
    "depth": (((1))),
    # trailing comment
}
`
    const info = extractPythonStaticInfo(source)
    expect(info.metadata).toEqual({
      a: 0,
      b: 123,
      c: 4.5,
      d: 0.5,
      e: 5,
      f: 1000,
      g: -2.5,
      h: 1000,
      depth: 1,
    })
  })

  it('supports triple-quoted and raw strings, escapes and unicode escapes', () => {
    const source = String.raw`
metadata = {
    "triple": """line1
line2""",
    "raw": r"a\nb",
    "escapes": "\x41\u0042",
}
`
    const info = extractPythonStaticInfo(source)
    expect(info.metadata).toEqual({
      triple: 'line1\nline2',
      raw: 'a\\nb',
      escapes: 'AB',
    })
  })

  it('returns null for a section whose value is not a literal', () => {
    const sources = [
      'metadata = {"x": f"{1}"}',
      'metadata = {"x": make_name()}',
      'metadata = {"x": SOME_CONST}',
      'metadata = {"x": 1 + 2}',
      'metadata = {"x": [1, foo]}',
      'metadata = {"x": "a" + "b"}',
      'metadata = {1, 2}',
      'metadata = {"x": b"bytes"}',
      'metadata = {"x": "a" "b"}',
    ]
    for (const source of sources) {
      const info = extractPythonStaticInfo(source)
      expect(info.metadata).toBeNull()
      expect(info.metadataStatus).toBe('unparsed')
    }
  })

  it('parses annotated top-level assignments and integer base literals', () => {
    const info = extractPythonStaticInfo(
      'metadata: dict[str, object] = {"hex": 0x10, "oct": 0o10, "bin": 0b1010}\n' +
        'requirements: dict = {"apiLevel": "2.15"}',
    )
    expect(info.metadata).toEqual({ hex: 16, oct: 8, bin: 10 })
    expect(info.metadataStatus).toBe('parsed')
    expect(info.requirements).toEqual({ apiLevel: '2.15' })
    expect(info.requirementsStatus).toBe('parsed')
  })

  it('keeps the valid section when only one section is non-literal', () => {
    const info = extractPythonStaticInfo(
      'metadata = {"name": some_call()}\nrequirements = {"apiLevel": "2.15"}',
    )
    expect(info.metadata).toBeNull()
    expect(info.requirements).toEqual({ apiLevel: '2.15' })
  })

  it('ignores assignments inside comments, strings and indented blocks', () => {
    const source = String.raw`
# metadata = {"fromComment": True}
text = "metadata = {'fromString': True}"
other = '''
metadata = {"fromTriple": True}
'''
def run(protocol):
    metadata = {"fromFunction": True}
    requirements = {"robotType": "Flex"}
`
    const info = extractPythonStaticInfo(source)
    expect(info.metadata).toBeNull()
    expect(info.requirements).toBeNull()
  })

  it('uses the last top-level assignment and handles a non-literal last one', () => {
    const first = extractPythonStaticInfo('metadata = {"a": 1}\nmetadata = {"b": 2}')
    expect(first.metadata).toEqual({ b: 2 })

    const second = extractPythonStaticInfo('metadata = {"a": 1}\nmetadata = {"b": dynamic()}')
    expect(second.metadata).toBeNull()
  })

  it('returns nulls when assignments are missing or malformed', () => {
    expect(extractPythonStaticInfo('')).toEqual({
      metadata: null,
      requirements: null,
      metadataStatus: 'missing',
      requirementsStatus: 'missing',
    })
    expect(extractPythonStaticInfo('metadata = {"x": 1')).toEqual({
      metadata: null,
      requirements: null,
      metadataStatus: 'unparsed',
      requirementsStatus: 'missing',
    })
    expect(extractPythonStaticInfo('metadata = {"x": 1} trailing')).toEqual({
      metadata: null,
      requirements: null,
      metadataStatus: 'unparsed',
      requirementsStatus: 'missing',
    })
  })

  it('does not treat a comparison as an assignment and keeps __proto__ as a literal key', () => {
    expect(extractPythonStaticInfo('print(metadata == {"x": 1})').metadata).toBeNull()
    const info = extractPythonStaticInfo('metadata = {"__proto__": {"polluted": True}}')
    expect(info.metadata).not.toBeNull()
    expect(Object.prototype.hasOwnProperty.call(info.metadata, '__proto__')).toBe(true)
    expect(info.metadata?.['__proto__']).toEqual({ polluted: true })
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('ignores assignments in one-line compound suites after semicolons', () => {
    const info = extractPythonStaticInfo(
      'requirements = {"apiLevel": "2.15"}\n' +
        'if False: pass; requirements = {"robotType": "Flex", "apiLevel": "2.16"}\n',
    )
    expect(info.requirements).toEqual({ apiLevel: '2.15' })
  })

  it('parses an assignment followed by an inline comment and another statement on the same line', () => {
    const info = extractPythonStaticInfo(
      'metadata = {"x": 1} # comment\nrequirements = {"apiLevel": "2.15"}; requirements = {"apiLevel": "2.16"}',
    )
    expect(info.metadata).toEqual({ x: 1 })
    expect(info.requirements).toEqual({ apiLevel: '2.16' })
  })

  it('applies top-level subscript writes and |= merges to literal sections', () => {
    const info = extractPythonStaticInfo(`
requirements = {"apiLevel": "2.15"}
requirements["robotType"] = "Flex"
requirements |= {"robotType": "OT-3"}
metadata = {"protocolName": "p"}
metadata["apiLevel"] = "2.20"
`)
    expect(info.requirements).toEqual({ apiLevel: '2.15', robotType: 'OT-3' })
    expect(info.requirementsStatus).toBe('parsed')
    expect(info.metadata).toEqual({ protocolName: 'p', apiLevel: '2.20' })
    expect(info.metadataStatus).toBe('parsed')
  })

  it('marks a section unparsed for unsupported later mutations', () => {
    const sources = [
      'requirements = {"apiLevel": "2.15"}\nrequirements["robotType"] = make_type()',
      'requirements = {"apiLevel": "2.15"}\nrequirements["robotType"] += "x"',
      'requirements = {"apiLevel": "2.15"}\nrequirements.update({"robotType": "Flex"})',
      'requirements = {"apiLevel": "2.15"}\ndel requirements["apiLevel"]',
      'requirements = {"apiLevel": "2.15"}\nrequirements["robotType"] = "Flex" if cond else "OT-2"',
      'requirements = {"apiLevel": "2.15"}\nrequirements["robotType"] |= {"x": "y"}',
    ]
    for (const source of sources) {
      const info = extractPythonStaticInfo(source)
      expect(info.requirements).toBeNull()
      expect(info.requirementsStatus).toBe('unparsed')
    }
  })

  it('respects execution order between assignments and mutations', () => {
    const overwritten = extractPythonStaticInfo(`
requirements = {"apiLevel": "2.15"}
requirements["robotType"] = "Flex"
requirements = {"apiLevel": "2.15"}
`)
    expect(overwritten.requirements).toEqual({ apiLevel: '2.15' })
    expect(overwritten.requirementsStatus).toBe('parsed')

    const applied = extractPythonStaticInfo(`
requirements = {"apiLevel": "2.15"}
requirements = {"robotType": "OT-2", "apiLevel": "2.15"}
requirements["robotType"] = "Flex"
`)
    expect(applied.requirements).toEqual({ robotType: 'Flex', apiLevel: '2.15' })
    expect(applied.requirementsStatus).toBe('parsed')

    const beforeAssignment = extractPythonStaticInfo('requirements["robotType"] = "Flex"')
    expect(beforeAssignment.requirements).toBeNull()
    expect(beforeAssignment.requirementsStatus).toBe('unparsed')
  })

  it('marks sections unparsed for writes inside module-level control flow', () => {
    const mutated = extractPythonStaticInfo(`
requirements = {"apiLevel": "2.15"}
if True:
    requirements["robotType"] = "Flex"
`)
    expect(mutated.requirements).toBeNull()
    expect(mutated.requirementsStatus).toBe('unparsed')

    const assigned = extractPythonStaticInfo(`
if cond:
    requirements = {"robotType": "Flex", "apiLevel": "2.15"}
`)
    expect(assigned.requirements).toBeNull()
    expect(assigned.requirementsStatus).toBe('unparsed')

    const resetByLaterTopLevel = extractPythonStaticInfo(`
requirements = {"apiLevel": "2.15"}
if cond:
    requirements["robotType"] = "Flex"
requirements = {"apiLevel": "2.16"}
`)
    expect(resetByLaterTopLevel.requirements).toEqual({ apiLevel: '2.16' })
    expect(resetByLaterTopLevel.requirementsStatus).toBe('parsed')
  })

  it('ignores writes inside function and class bodies', () => {
    const info = extractPythonStaticInfo(`
requirements = {"apiLevel": "2.15"}
class Helper:
    requirements = {"robotType": "Flex"}
def run(protocol):
    requirements["robotType"] = "Flex"
`)
    expect(info.requirements).toEqual({ apiLevel: '2.15' })
    expect(info.requirementsStatus).toBe('parsed')
  })
})
