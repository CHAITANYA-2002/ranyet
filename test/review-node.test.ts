/** Programs that a review broke ranyet with in Node. Each must behave as it does without ranyet, and get true verdicts. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { preloadOption } from '../src/run/preload.ts'
import { bare, installed, ranyet } from './cli.ts'
import { makeRepo } from './harness.ts'

const node = process.execPath
const major = Number(process.versions.node.split('.')[0])
const VITEST = path.resolve('node_modules/vitest/vitest.mjs')
const MOCK_FS = path.resolve('node_modules/mock-fs')
/** It reaches deep into Node, so a new Node can break it until its next release. */
const mockFsLoads = spawnSync(node, ['-e', `require(${JSON.stringify(MOCK_FS)})`]).status === 0

interface More { readonly skip?: string | false; readonly letters?: Record<string, string>; /** Files that the command writes. */ readonly writes?: string[]; readonly normal?: (out: string) => string; readonly installed?: boolean }
function same(name: string, files: Record<string, string>, command: string[], more: More = {}): void {
  test(name, { skip: more.skip }, () => {
    const run = (with_: boolean) => {
      const repo = makeRepo({ 'package.json': '{}' })
      try {
        repo.write(files)
        const result = with_ ? ranyet(repo.root, command, more.installed ? { cli: installed() } : {}) : null
        const { stdout, status, stderr } = result?.run ?? bare(repo.root, command)
        const normal = more.normal ?? ((s: string) => s)
        return { seen: { stdout: normal(stdout), status, files: (more.writes ?? []).map((f) => fs.readFileSync(path.join(repo.root, f), 'utf8')) }, stderr, result }
      } finally { repo.dispose() }
    }
    const [plain, own] = [run(false), run(true)]
    assert.deepEqual(own.seen, plain.seen, own.stderr)
    for (const [file, want] of Object.entries(more.letters ?? {})) assert.equal(own.result!.letters(file), want, `${file} ${JSON.stringify(own.result!.report.files.map((f) => [f.path, f.status, f.why, f.runtimes, own.result!.letters(f.path)]))}`)
  })
}

same('--require files run once and can open a port', {
  'setup.cjs': "console.log('setup')\nconst s = require('http').createServer(() => {}).listen(5811, () => s.unref())\n", 'a.cjs': "setTimeout(() => console.log('done'), 200)\n",
}, [node, '--require', './setup.cjs', 'a.cjs'], { letters: { 'a.cjs': 'R', 'setup.cjs': 'RR' } })
same('a --require file that loads an ES module', {
  'm2.mjs': 'export const x = 1\n', 'm.mjs': "import { x } from './m2.mjs'\nexport const y = x + 1\n", 'pre.cjs': "console.log(require('./m.mjs').y)\n", 'a.cjs': "console.log('app')\n",
}, [node, '--require', './pre.cjs', 'a.cjs'], { skip: major < 22 && 'needs require of ES modules', letters: { 'a.cjs': 'R' } })

same('tests that replace fs.writeFileSync and JSON.stringify', {
  'a.test.cjs': `const { test, mock } = require('node:test'), fs = require('fs'), assert = require('assert')
const { save } = require('./save.cjs')
test('files', () => {
  const m = mock.method(fs, 'writeFileSync', () => {})
  save(1)
  assert.equal(m.mock.callCount(), 1)
  mock.reset()
})
test('json', () => {
  mock.method(JSON, 'stringify', () => { throw new Error('boom') })
  assert.equal(save(2), 'cannot')
  mock.reset()
})
`,
  'save.cjs': "const fs = require('fs')\nexports.save = (n) => {\n  try {\n    const text = JSON.stringify({ n })\n    fs.writeFileSync('x.json', text)\n    return 'saved'\n  } catch {\n    return 'cannot'\n  }\n}\n",
}, [node, '--test-reporter', 'tap', 'a.test.cjs'], { letters: { 'save.cjs': 'RR.RRR.R..' }, normal: (s) => s.replace(/(duration_ms|location:).*/g, '') })

same('names that ES modules import from CommonJS files', {
  'x.cjs': 'const foo = () => 1\nconst bar = () => 2\nmodule.exports = {\n  foo: foo,\n  bar: bar,\n}\n',
  'y.cjs': 'Object.defineProperty(exports, "__esModule", { value: true });\nconst x = require("./x.cjs");\nObject.defineProperty(exports, "helper", {\n  enumerable: true,\n  get: function () {\n    return x.foo;\n  }\n});\nexports.other = void 0;\nexports.other = 5;\n',
  'a.mjs': "import { foo, bar } from './x.cjs'\nimport * as all from './y.cjs'\nimport { helper, other } from './y.cjs'\nconsole.log(foo(), bar(), helper(), other, Object.keys(all).sort().join())\n",
}, [node, 'a.mjs'], { letters: { 'x.cjs': 'RRRRR.', 'a.mjs': '...R' } })

const WORKERS = {
  'pick.mjs': "export function pick(n) {\n  if (n > 5) {\n    return 'big'\n  }\n  return 'small'\n}\n",
  'check.mjs': "export function check(n) {\n  if (n > 5) {\n    return 'yes'\n  }\n  return 'no'\n}\n",
  'w.mjs': "import { parentPort } from 'node:worker_threads'\nimport { check } from './check.mjs'\nparentPort.postMessage(check(9))\n",
  'main.mjs': "import { Worker } from 'node:worker_threads'\nimport { pick } from './pick.mjs'\nconst a = pick(1)\nconst w = new Worker(new URL('./w.mjs', import.meta.url))\nconst b = await new Promise((r) => w.on('message', r))\nconst c = 1\nconsole.log(a, b, c)\n",
}
same('ES modules in worker threads', WORKERS, [node, 'main.mjs'], { letters: { 'pick.mjs': '.RN.R.', 'check.mjs': '.RR.N.', 'w.mjs': '..R', 'main.mjs': '..RRRRR' } })
same('a worker with an environment of its own', {
  'a.cjs': "const { Worker } = require('worker_threads')\nnew Worker('./b.cjs', { env: { MODE: 'fast' } })\n", 'b.cjs': "console.log(process.env.MODE)\nif (!process.env.MODE)\n  console.log('no')\n",
}, [node, 'a.cjs'], { letters: { 'b.cjs': 'RRN' } })

same('the text of functions, and functions that run elsewhere as text', {
  'a.cjs': `const { Worker } = require('worker_threads')
function theme(a, b = 2) {
  const dark = a ? b : 0
  if (dark) return [
    a,
    b,
  ]
  return dark
}
console.log(theme.toString(), String((x) => x ?? 1), Function.prototype.toString.toString())
function job() {
  const n = 6 * 7
  require('worker_threads').parentPort.postMessage(n)
}
function unused() {
  return 1
}
new Worker('(' + job + ')()', { eval: true }).on('message', (m) => console.log(m, theme(1).length))
`,
}, [node, 'a.cjs'], { letters: { 'a.cjs': 'RRPRRR.N.U.UU..N.R' } })

same('children with options of their own', {
  'a.cjs': "const { exec, execSync, spawnSync } = require('child_process')\nexec('node b.cjs', { env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=512' } }, (e, out) => {\n  console.log(out)\n  console.log(String(execSync('node c.cjs', { env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=512' } })))\n  const { PATH, Path, SystemRoot } = process.env\n  console.log(String(execSync('node d.cjs', { env: { PATH: PATH ?? Path, SystemRoot } })))\n})\n",
  'b.cjs': "console.log('b')\n", 'c.cjs': "console.log('c')\n", 'd.cjs': "console.log('d')\n",
}, [node, 'a.cjs'], { letters: { 'b.cjs': 'R', 'c.cjs': 'R', 'd.cjs': 'U' } })

same('a stack overflow that the program catches', {
  'a.cjs': "let hits = 0\nfunction parse(n) {\n  try {\n    return parse(n + 1)\n  } catch (e) {\n    hits++\n    return fallback(n)\n  }\n}\nfunction fallback(n) {\n  return n > 0\n}\nconsole.log(parse(0), hits > 0)\n",
}, [node, 'a.cjs'], { letters: { 'a.cjs': 'R..R.RR...R.R' } })

same('programs with their own Symbol and globalThis', {
  's.mjs': 'export class Symbol { constructor(n) { this.n = n } }\n', 'a.mjs': "import { Symbol } from './s.mjs'\nconst globalThis = { app: 1 }\nconsole.log(new Symbol('x').n, globalThis.app)\n",
}, [node, 'a.mjs'], { letters: { 'a.mjs': '.RR' } })

same('hooks of the program beside those of ranyet', {
  'pass.mjs': "import { registerHooks } from 'node:module'\nregisterHooks({ load: (url, context, next) => next(url, context) })\n", 'b.cjs': 'exports.b = 1\nif (exports.b > 1)\n  exports.c = 2\n', 'a.mjs': "import { b } from './b.cjs'\nconsole.log(b)\n",
}, [node, '--import', './pass.mjs', 'a.mjs'], { skip: major < 22 && 'needs registerHooks', letters: { 'a.mjs': '.R', 'b.cjs': 'RRN' } })

same('module hooks of the program itself', {
  'hooks.mjs': "export async function load(url, context, next) {\n  return next(url, context)\n}\n", 'reg.mjs': "import { register } from 'node:module'\nregister('./hooks.mjs', import.meta.url)\n", 'a.mjs': "console.log('a')\n",
}, [node, '--import', './reg.mjs', 'a.mjs'], { letters: { 'hooks.mjs': '.R.', 'reg.mjs': '.R', 'a.mjs': 'R' } })

same('coverage of Node: same numbers, and ranyet cannot tell', {
  'sum.mjs': "export function sum(a, b) {\n  if (a > 100) {\n    return 'big'\n  }\n  return a + b\n}\n", 'sum.test.mjs': "import { test } from 'node:test'\nimport assert from 'node:assert'\nimport { sum } from './sum.mjs'\ntest('sum', () => assert.equal(sum(1, 2), 3))\n",
}, [node, '--test', '--experimental-test-coverage', '--test-reporter', 'tap', 'sum.test.mjs'], { installed: true, letters: { 'sum.mjs': '.UU.U.' }, normal: (s) => s.replace(/duration_ms.*/g, '').replace(/\s*\|\s*/g, '|') })

same('ES modules made with vm.SourceTextModule, as in Jest', {
  'm.js': "export const x = 1\nif (x > 1)\n  console.log('no')\n",
  'a.cjs': "const vm = require('vm'), fs = require('fs'), path = require('path')\nconst context = vm.createContext({ console })\nconst m = new vm.SourceTextModule(fs.readFileSync('m.js', 'utf8'), { identifier: path.resolve('m.js'), context })\nm.link(() => {}).then(() => m.evaluate()).then(() => console.log(m.namespace.x))\n",
}, [node, '--experimental-vm-modules', '--no-warnings', 'a.cjs'], { letters: { 'm.js': 'RRN' } })

same('mock-fs that is never restored', {
  'm.cjs': `const mock = require(${JSON.stringify(MOCK_FS)})
function after(n) {
  if (n > 5)
    return 'never'
  return 'ran after mock'
}
mock({ 'x.txt': 'x' })
process._rawDebug(after(1))
process.stdout.write(after(1))
`,
}, [node, 'm.cjs'], { skip: !mockFsLoads && 'mock-fs does not work with this Node', letters: { 'm.cjs': 'R.RNR.RRR' } })

same('code inside with, in a sealed context, and in the wrapper of a test runner', {
  'a.cjs': "const out = []\nconst scope = new Proxy({ out, a: 1 }, { has: () => true, get: (t, k) => { if (k === Symbol.unscopables) return undefined; if (!(k in t)) throw new ReferenceError(String(k)); return t[k] } })\nwith (scope) {\n  out.push(a)\n  out.push(a)\n}\nconsole.log(out)\n",
  'x.js': 'k + 1\nvar unused = 1\n', 'w.js': "const one = 1\nif (one > 1)\n  console.log('no')\nmodule.exports = one\n",
  'run.cjs': `const vm = require('vm'), fs = require('fs'), path = require('path')
require('./a.cjs')
console.log(vm.runInNewContext(fs.readFileSync('x.js', 'utf8'), Object.freeze({ k: 2 }), path.resolve('x.js')))
const m = { exports: {} }
vm.runInThisContext('({"run":function(module){' + fs.readFileSync('w.js', 'utf8') + '\\n}})', { filename: path.resolve('w.js') }).run(m)
console.log(m.exports)
`,
}, [node, 'run.cjs'], { letters: { 'a.cjs': 'RP.UU.R', 'x.js': 'UU', 'w.js': 'RRNR' } })

same('inline snapshots land in the right call', {
  'package.json': '{"type":"module"}', 'calc.test.js': "import { expect, it } from 'vitest'\nit('a', () => {\n  const one = 1\n  expect(one).toMatchInlineSnapshot()\n  expect(2).toMatchInlineSnapshot()\n  if (one > 1) expect(3).toMatchInlineSnapshot()\n})\n",
}, [node, VITEST, 'run', '--globals'], { writes: ['calc.test.js'], normal: () => '' })

test('a program that outlives ranyet can still start Node', () => {
  const run = spawnSync(node, ['-e', 'console.log(1)'], { env: { ...process.env, NODE_OPTIONS: preloadOption(path.resolve('no-such-folder')) }, encoding: 'utf8' })
  assert.deepEqual([run.stdout, run.status], ['1\n', 0], run.stderr)
})

/** What Node prints when a program ends with an error: without frames of its own, whose number differs. */
const printed = (text: string) => text.replace(/^[^]*?ranyet: live view[^\n]*\n/, '').replace(/\nranyet: [^]*$/, '').split('\n').filter((l) => !/^\s+at .*node:internal/.test(l)).map((l) => l.replace(/ \{$/, '')).join('\n').trim()
for (const [name, file, text] of [
  ['CommonJS', 'a.cjs', "const items = [{ name: 'tea' }]\nfunction total() {\n  for (const item of items) {\n    if (!item.price) throw new Error('no price for ' + item.name)\n  }\n}\ntotal()\n"],
  ['an ES module', 'a.mjs', 'const f = (u) => u.name.first\nsetTimeout(() => { f(undefined) }, 5)\n'],
  ['a rejected promise', 'a.mjs', "const read = async () => { throw Object.assign(new TypeError('bad'), { code: 'E_X' }) }\nawait read()\n"],
  ['an error of Node itself', 'a.cjs', "const fs = require('fs')\nif (fs) fs.readFileSync('none.txt')\n"],
  ['an error of the engine', 'a.cjs', "const text = '{ bad'\nconst v = JSON.parse(text)\n"],
  ['an assertion', 'a.cjs', "const assert = require('assert')\nif (assert) assert.strictEqual(1, 2)\n"],
  ['reasons', 'a.cjs', "let first\ntry { null.x } catch (e) { first = e }\nif (first) throw new Error('save failed', { cause: first })\n"],
  ['somebody looks at it', 'a.cjs', "process.on('uncaughtExceptionMonitor', (e) => console.log(e.stack.split('\\n')[0]))\nif (process) throw new Error('x')\n"],
  ['no error at all', 'a.cjs', "const x = 1\nthrow x\n"],
] as const) test(`the last words of a program that fails show the code as it was written: ${name}`, () => {
  const [one, two] = [makeRepo(), makeRepo()]
  try {
    for (const repo of [one, two]) repo.write({ [file]: text })
    const [plain, own] = [bare(one.root, [node, file]), ranyet(two.root, [node, file])]
    const same = (s: string, root: string) => printed(s).replaceAll(root, '').replaceAll(root.replace(/\\/g, '\\\\'), '').replaceAll(root.replace(/\\/g, '/'), '')
    assert.equal(own.run.status, plain.status)
    assert.equal(own.run.stdout, plain.stdout)
    if (name === 'somebody looks at it') return
    assert.doesNotMatch(own.run.stderr, name === 'no error at all' ? /node-hook/ : /__ran|node-hook/)
    if (name !== 'no error at all') assert.equal(same(own.run.stderr, two.root), same(plain.stderr, one.root))
  } finally { one.dispose(); two.dispose() }
})

test('an error that is thrown on another line than it was made on: no line is better than a wrong one', () => {
  const repo = makeRepo()
  try {
    repo.write({ 'a.cjs': "function load() {\n  const e = new Error('not found')\n  e.status = 404\n  throw e\n}\nload()\n" })
    const { run } = ranyet(repo.root, [node, 'a.cjs'])
    assert.doesNotMatch(run.stderr, /__ran|^\s*\^/m)
    assert.match(run.stderr, /Error: not found\r?\n\s+at load \(.*a\.cjs:2:13\)/)
  } finally { repo.dispose() }
})

same('messages of failed assert() calls', {
  'a.cjs': "const assert = require('assert')\nconst v = 0\nconst said = (f) => { try { f() } catch (e) { console.log(e.message) } }\nsaid(() => {\n  assert.ok(v === 1 || v)\n})\nsaid(() => {\n  assert(v ? 1 : 0)\n})\n",
}, [node, 'a.cjs'], { skip: major < 22 && 'Node 20 finds the text by its column, see issue 7', letters: { 'a.cjs': 'RRRRR.RR.' } })

test('Vitest: a file that no test imports was never loaded', () => {
  const repo = makeRepo({ 'package.json': '{"type":"module"}' })
  try {
    fs.symlinkSync(path.resolve('node_modules'), path.join(repo.root, 'node_modules'), 'junction')
    repo.write({ 'a.test.js': "import { expect, test } from 'vitest'\ntest('a', () => { expect(1).toBe(1) })\n", 'unused.js': 'export const x = 1\n' })
    const { report, run } = ranyet(repo.root, [node, VITEST, 'run'])
    assert.equal(run.status, 0, run.stdout + run.stderr)
    assert.deepEqual(report.files.filter((f) => f.path === 'unused.js').map((f) => [f.status, f.counts.never]), [['not-loaded', 1]])
  } finally { repo.dispose() }
})
