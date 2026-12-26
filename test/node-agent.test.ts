import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeRepo, track, verdicts } from './harness.ts'

const TSX = pathToFileURL(path.resolve('node_modules/tsx/dist/loader.mjs')).href

const CASES: { name: string; file: string; args?: string[]; lines: [string, string][] }[] = [
  {
    name: 'plain script with a crash inside a function', file: 'a.cjs', lines: [
      ['function crash(input) {', '.'], ['  let r', '.'], ['  r = JSON.parse(input)', 'R'], ['  const after = r.x', 'N'], ['  return after', 'N'], ['}', '.'],
      ["try { crash('{bad') } catch (e) {}", 'R'],
    ],
  },
  {
    name: 'async code, loops and unused branches in an ES module', file: 'b.mjs', lines: [
      ["import fs from 'node:fs'", '.'], ['async function slow(ok) {', '.'], ['  await new Promise((r) => setTimeout(r, 20))', 'R'],
      ['  if (!ok) {', 'R'], ["    console.log('never')", 'N'], ['  } else {', '.'], ['    fs.existsSync(".")', 'R'], ['  }', '.'],
      ['  for (const x of []) {', 'R'], ['    console.log(x)', 'N'], ['  }', '.'], ['  return ok ? go() : stop()', 'P'], ['}', '.'],
      ['const go = () => 1', 'R'], ['const stop = () => 2', 'P'], ['await slow(true)', 'R'],
    ],
  },
  {
    name: 'TypeScript through tsx', file: 'src/c.ts', args: ['--import', TSX], lines: [
      ['interface Item { id: number }', '.'], ["type S = 'a' | 'b'", '.'], ['enum Color { Red, Blue }', 'R'], ['class Cart {', '.'], ['  private items: Item[] = []', 'R'],
      ['  add(item: Item): this {', '.'], ['    this.items.push(item)', 'R'], ['    return this', 'R'], ['  }', '.'],
      ['  clear(): void {', '.'], ['    this.items = []', 'N'], ['  }', '.'], ['}', '.'],
      ['const cart = new Cart()', 'R'], ['cart', 'R'], ['  .add({ id: 1 })', 'R'], ['  .add({ id: Color.Red } as Item)', 'R'],
      ['switch (Color.Blue as Color) {', 'R'], ['  case Color.Red:', '.'], ["    console.log('red')", 'N'], ['    break', 'N'], ['  default:', '.'], ["    console.log('blue')", 'R'], ['}', '.'],
    ],
  },
  {
    name: 'a return that throws was reached, the code after it was not', file: 'e.cjs', lines: [
      ['function read(o) {', '.'], ['  return o.a.b', 'R'], ['}', '.'], ['function other(o) {', '.'], ['  return o.a', 'N'], ['}', '.'],
      ['try {', '.'], ['  read({})', 'R'], ['  other({})', 'N'], ['} catch {}', '.'],
    ],
  },
  {
    name: 'early exit', file: 'd.cjs', lines: [["console.log('one')", 'R'], ['process.exit(0)', 'R'], ["console.log('two')", 'N']],
  },
]

for (const c of CASES) {
  test(c.name, async () => {
    const repo = makeRepo({ 'package.json': '{}' })
    try {
      repo.write({ [c.file]: c.lines.map(([l]) => l).join('\n') + '\n' })
      const { store, run } = await track(repo, process.execPath, [...(c.args ?? []), c.file])
      assert.equal(run.stderr, '')
      const got = verdicts(store, c.file)
      assert.deepEqual(c.lines.map(([l], i) => `${got[i]} ${l}`), c.lines.map(([l, want]) => `${want} ${l}`))
    } finally { repo.dispose() }
  })
}

test('classes with fields and static blocks do not crash Node', async () => {
  const repo = makeRepo({ 'package.json': '{"type":"module"}' })
  try {
    repo.write({
      'a.mjs': 'class A {\n  static { globalThis.q = this }\n  a = Math.abs(1)\n}\nclass B extends A {\n  static { globalThis.w = this }\n  b = () => {\n    return this.a\n  }\n}\nnew B().b()\n',
      'b.ts': 'export class Store {\n  private files = new Map<string, number>()\n  constructor(private readonly root: string) {}\n  size(): number {\n    return this.files.size + this.root.length\n  }\n}\nnew Store("/x").size()\n',
    })
    for (const [file, line] of [['a.mjs', 8], ['b.ts', 5]] as const) {
      const { store, run } = await track(repo, process.execPath, ['--import', TSX, file])
      assert.equal(run.status, 0, run.stderr)
      assert.equal(store.view().find((f) => f.path === file)!.lines.get(line)!.state, 'ran')
    }
  } finally { repo.dispose() }
})

test('an uncaught error is named where it was thrown', async () => {
  const repo = makeRepo()
  try {
    repo.write({ 'e.cjs': "function b() {\n  const v = JSON.parse('{')\n  return v\n}\nb()\n" })
    const { store, run } = await track(repo, process.execPath, ['e.cjs'])
    assert.equal(run.status, 1)
    assert.match(store.view()[0]!.lines.get(2)!.error ?? '', /SyntaxError/)
  } finally { repo.dispose() }
})

test('only changed lines are judged, and worker threads and child processes are followed', async () => {
  const repo = makeRepo({ 'main.cjs': 'function old() {\n  return 1\n}\nold()\n' })
  try {
    repo.write({
      'main.cjs': "function old() {\n  return 1\n}\nold()\nnew (require('worker_threads').Worker)('./w.cjs')\nrequire('child_process').execFileSync(process.execPath, ['c.cjs'])\n",
      'w.cjs': "globalThis.w = 1\n", 'c.cjs': 'globalThis.c = 1\n', 'unused.cjs': 'globalThis.u = 1\n',
    })
    const { store } = await track(repo, process.execPath, ['main.cjs'])
    assert.equal(verdicts(store, 'main.cjs'), 'RR')
    assert.equal(verdicts(store, 'w.cjs'), 'R')
    assert.equal(verdicts(store, 'c.cjs'), 'R')
    assert.equal(verdicts(store, 'unused.cjs'), 'N')
    assert.equal(store.view().find((f) => f.path === 'unused.cjs')!.status, 'not-loaded')
  } finally { repo.dispose() }
})
