import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyzeJs } from '../src/analyze/js.ts'
import { watchRanges } from '../src/analyze/lookup.ts'

const kinds = (file: string, code: string) => {
  const a = analyzeJs(file, code)!
  return a.lines.map((ids) => ids.map((id) => a.regions[id]!.kind).join('+') || '-')
}

test('types, imports, comments, braces and headers never count as code', () => {
  assert.deepEqual(kinds('a.ts', [
    "import x from 'x'", 'interface A {', '  id: number', '}', "type B = 'a' | 'b'", '// note', 'export function f(', '  a: A,', ') {',
    '  let r', '}', 'declare const z: number', 'export { x }',
  ].join('\n')), Array(13).fill('-'))
})

test('statements, multi-line statements and bodies are separate', () => {
  assert.deepEqual(kinds('a.ts', [
    'const f = () => {', '  go(', '    1,', '  )', '}', 'if (a) {', '  b()', '} else {', '  c()', '}', 'const g = (x) => x + 1',
  ].join('\n')), ['statement', 'statement', 'statement', '-', '-', 'statement', 'statement', '-', 'statement', '-', 'statement+arrow'])
})

test('both sides of conditions are branches', () => {
  assert.deepEqual(kinds('a.tsx', ['const v = ok ? one() : two()', 'const w = ok && (', '  <b>hi</b>', ')'].join('\n')),
    ['statement+branch+branch', 'statement', 'branch', '-'])
})

test('switch, try and class parts', () => {
  assert.deepEqual(kinds('a.ts', [
    'switch (x) {', '  case 1:', '    a()', '    break', '  default:', '    b()', '}', 'try {', '  c()', '} catch (e) {', '  d()', '} finally {', '  e2()', '}',
    'class K {', '  n = make()', '  t: string', '  go() {', '    return 1', '  }', '}',
  ].join('\n')), ['statement', '-', 'statement', 'statement', '-', 'statement', '-', '-', 'statement', '-', 'statement', '-', 'statement', '-',
    '-', 'field', '-', '-', 'statement', '-', '-'])
})

test('broken code returns null or a partial result, never throws', () => {
  assert.doesNotThrow(() => analyzeJs('a.ts', 'function ( { ]'))
  assert.equal(analyzeJs('a.ts', 'const a = "unterminated'), null)
})

test('watch ranges cover whole statements and merge', () => {
  const a = analyzeJs('a.ts', 'a(\n1,\n2)\nb()\n\n\nc()')!
  assert.deepEqual(watchRanges(a, [2]), [[1, 4]])
  assert.deepEqual(watchRanges(a, [7]), [[7, 7]])
})
