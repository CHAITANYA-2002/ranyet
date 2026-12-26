// Every common statement style, once executed and once skipped by a guard. No guessed verdicts allowed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeRepo, track, verdicts } from './harness.ts'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
const forms = `foo()
o.foo()
o.x.foo().bar()
await foo()
if (foo()) bar()
if (o.a) bar()
if (a) bar()
if (a && b) bar()
while (foo()) break
while (a) { a = 0 }
do { foo() } while (foo())
for (const k of foo()) bar(k)
for (const k in o) bar(k)
for (;;) { break }
for (let i = 0; i < 1; i++) foo()
switch (foo()) { case 1: foo() }
switch (a) { case 1: foo() }
throw foo()
throw new Error('x')
return foo()
return a
return
return o.a
return a ? foo() : 2
return { a, b: 1 }
return [1, 2]
return \`x\${a}\`
return () => foo()
a = 1
a++
o.a = 1
o.a += foo()
delete o.a
a ||= foo()
const z1 = 1
const { z2 } = o
const [z3 = foo()] = o.list
let z4 = foo(), z5 = 2
const z6 = async () => { await foo() }
const z7 = function () { return 1 }
const z8 = class { m() { return 1 } }
new Foo()
;[1, 2].forEach((x) => foo(x))
;(() => foo())()
\`a\`
'str'.length
a
void foo()
o?.foo?.()
o.x?.y
yield1: for (;;) { break yield1 }
debugger
import('node:fs')
const z9 = a as unknown as string
const z10 = <number>a
foo!()
const z11 = o satisfies object`.split('\n')
const TSX = pathToFileURL(path.resolve('node_modules/tsx/dist/loader.mjs')).href
// foo() returns 0 and `a` is 1, so one part of each of these really does not run.
const PARTIAL = new Set(['if (foo()) bar()', 'while (foo()) break', 'for (const k of foo()) bar(k)', 'switch (foo()) { case 1: foo() }', 'switch (a) { case 1: foo() }',
  'return a ? foo() : 2', 'return () => foo()', 'a ||= foo()', 'const z6 = async () => { await foo() }', 'const z7 = function () { return 1 }', 'const z8 = class { m() { return 1 } }'])
const verdict = (f: string, called: boolean) => (called ? (PARTIAL.has(f) ? 'P' : 'R') : 'N')
async function run(ext: string, called: boolean) {
  const list = forms.filter((f) => ext === 'ts' || !/ as | satisfies |<number>|foo!/.test(f))
  const pre = `let a${ext === 'ts' ? ': any' : ''} = 1, b = 1; const o${ext === 'ts' ? ': any' : ''} = { a: 1, x: { foo: () => ({ bar() {} }) }, foo() {}, list: [] }; const foo = (_${ext === 'ts' ? '?: any' : ''})${ext === 'ts' ? ': any' : ''} => 0, bar = foo; class Foo {}\n`
  const body = list.map((f, i) => `async function f${i}(flag${ext === 'ts' ? ': boolean' : ''}) {\n  if (flag) return\n  ${f}\n}\n${called ? `await f${i}(false).catch(() => 0)` : `await f${i}(true)`}`).join('\n')
  const repo = makeRepo({ 'package.json': '{"type":"module"}' })
  repo.write({ ['t.' + ext]: pre + body + '\n' })
  const { store, run } = await track(repo, process.execPath, [...(ext === 'ts' ? ['--import', TSX] : []), 't.' + ext])
  assert.equal(run.stderr, '')
  const v = verdicts(store, 't.' + ext)
  repo.dispose()
  const got = Object.fromEntries(list.map((f, i) => [f, v[1 + i * 5 + 2]]))
  const want = Object.fromEntries(list.map((f) => [f, verdict(f, called)]))
  assert.deepEqual(got, want)
}
for (const ext of ['mjs', 'ts']) for (const called of [true, false]) test(`${ext}, ${called ? 'executed' : 'skipped'}`, () => run(ext, called))
