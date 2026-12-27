/** A program must do exactly the same with and without ranyet: output, exit code, and what its tests can see. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { bare, ranyet, python } from './cli.ts'
import { makeRepo } from './harness.ts'

const require = createRequire(import.meta.url)
const node = process.execPath

function same(name: string, files: Record<string, string>, command: string[], more: { skip?: boolean; input?: string; letters?: Record<string, string> } = {}): void {
  test(name, { skip: more.skip }, () => {
    const repo = makeRepo()
    try {
      repo.write(files)
      const plain = bare(repo.root, command, more.input)
      const { run, letters } = ranyet(repo.root, command, { input: more.input })
      assert.equal(run.stdout, plain.stdout, run.stderr)
      assert.equal(run.status, plain.status, run.stderr)
      for (const [file, want] of Object.entries(more.letters ?? {})) assert.equal(letters(file), want, file)
    } finally { repo.dispose() }
  })
}

same('switch with a call and a closure over a case variable (crashed Node 22 with breakpoints)', {
  'a.cjs': "function f(k) {\n  switch (String(k)) {\n    case 'a':\n      const y = k\n      return () => y\n  }\n}\nconsole.log(f('a')())\n",
}, [node, 'a.cjs'], { letters: { 'a.cjs': '.R.RP..R'.replace('P', 'R') } })

same('exit codes', { 'a.cjs': 'console.log(1)\nprocess.exit(7)\n' }, [node, 'a.cjs'], { letters: { 'a.cjs': 'RR' } })
same('uncaught errors', { 'a.cjs': "console.log(1)\nthrow new Error('x')\n" }, [node, 'a.cjs'])
same('standard input', { 'a.cjs': "process.stdin.on('data', (d) => console.log('got ' + d))\n" }, [node, 'a.cjs'], { input: 'hello' })

same('arguments with spaces, quotes, percent signs, line breaks and a trailing backslash', { 'a.cjs': 'console.log(JSON.stringify(process.argv.slice(2)))\n' },
  [node, 'a.cjs', 'C:\\my dir\\', 'next', '%USERNAME%', '{"a":"b\\\\c \\"q\\""}', 'line1\nline2', '&', '|', '^', ''])

same('tests that replace fs, timers and Date', {
  'a.test.cjs': `const { mock } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const save = (n) => { fs.appendFileSync('never-written', String(n)); return n }
{
  const m = mock.method(fs, 'appendFileSync', () => {})
  const s = mock.method(fs, 'statSync')
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'setImmediate', 'Date'] })
  save(1)
  assert.equal(m.mock.callCount(), 1)
  assert.equal(s.mock.callCount(), 0)
}
process.on('exit', () => console.log('done'))
`,
}, [node, 'a.test.cjs'])

same('code that reads itself, call sites, names and lengths', {
  'a.cjs': `Error.prepareStackTrace = (_, sites) => sites
try { null.x } catch (e) { console.log(Array.isArray(e.stack)) }
class E extends Error { get message() { console.log('read'); return 'x' } }
try { throw new E() } catch {}
console.log(Object.getOwnPropertyNames(Number.prototype).length, Object.keys(globalThis).filter((k) => /lit/.test(k)))
const f = (a, b = 2) => a + b
console.log(f.name, f.length, (function g() {}).name, process.listenerCount('exit'), [1, 2, 3].map((x) => x * 2).join())
`,
}, [node, 'a.cjs'])

same('a function whose text is sent to another place', {
  'a.cjs': `const work = (n) => {
  if (n > 1) return n * 2
  return 0
}
const { stdout } = require('child_process').spawnSync(process.execPath, ['-e', 'console.log((' + work + ')(4))'], { encoding: 'utf8' })
console.log(stdout.trim())
`,
}, [node, 'a.cjs'])

same('a program that uses the inspector itself', {
  'a.cjs': `const { Session } = require('inspector')
const s = new Session()
s.connect()
let paused = 0
s.on('Debugger.paused', () => { paused++ })
s.post('Debugger.enable')
try { JSON.parse('{') } catch {}
console.log(paused)
`,
}, [node, 'a.cjs'], { letters: { 'a.cjs': 'RRRRPRRR' } })

same('an imported CommonJS file keeps its full require', {
  'a.mjs': "import './b.cjs'\n", 'b.cjs': "console.log(typeof require.cache, typeof require.extensions, typeof module.parent, require.resolve('./b.cjs').length > 5)\n",
}, [node, 'a.mjs'], { letters: { 'b.cjs': 'R' } })

same('the permission model', { 'a.cjs': "console.log('hi')\n" }, [node, '--permission', '--allow-fs-read=*', 'a.cjs'])
same('frozen built-ins', { 'a.cjs': "console.log('hi')\n" }, [node, '--frozen-intrinsics', '--no-warnings', 'a.cjs'], { letters: { 'a.cjs': 'R' } })
same('no code from strings', { 'a.cjs': "console.log('hi')\n" }, [node, '--disallow-code-generation-from-strings', 'a.cjs'], { letters: { 'a.cjs': 'R' } })

same('vm contexts and the value of a script', {
  'a.cjs': `const vm = require('vm')
console.log(vm.runInNewContext('const a = 1; if (a) a + 1; else 0', {}, 'x.js'), vm.runInThisContext('5'), new vm.Script('b * 2').runInNewContext({ b: 4 }))
console.log(new vm.Script('1') instanceof vm.Script, vm.compileFunction('return a', ['a'])(3))
`,
}, [node, 'a.cjs'])

test('esbuild gives the same output for a build', () => {
  const repo = makeRepo()
  try {
    repo.write({ 'a.cjs': "const { transformSync } = require(process.argv[2])\nconsole.log(transformSync('const a = 1;\\nconsole.log( a );', { minifyWhitespace: true, sourcemap: true }).code)\n" })
    const command = [node, 'a.cjs', require.resolve('esbuild')]
    assert.equal(ranyet(repo.root, command).run.stdout, bare(repo.root, command).stdout)
  } finally { repo.dispose() }
})

test('hot loops and many thrown errors stay fast', () => {
  const repo = makeRepo()
  try {
    repo.write({
      'a.cjs': `function step(x) {
  if (x < 0) {
    throw new Error('neg')
  }
  return (x * 31 + 7) % 1000003
}
let s = 1
for (let i = 0; i < 30000000; i++) s = step(s)
let n = 0
for (let i = 0; i < 5000; i++) try { JSON.parse('{') } catch { n++ }
console.log(s, n)
`,
    })
    const added: number[] = []
    // Other tests run beside this one, so one slow try proves nothing.
    while (added.length < 3 && !added.some((ms) => ms < 6000)) {
      let begin = Date.now()
      const plain = bare(repo.root, [node, 'a.cjs'])
      const without = Date.now() - begin
      begin = Date.now()
      const { run, letters } = ranyet(repo.root, [node, 'a.cjs'])
      added.push(Date.now() - begin - without)
      assert.equal(run.stdout, plain.stdout)
      assert.equal(letters('a.cjs'), '.RN.R.RRRRR')
    }
    assert.ok(Math.min(...added) < 6000, `ranyet added ${added.join(', ')} ms`)
  } finally { repo.dispose() }
})

// ---- Python
const PY = { skip: !python }
/** From 3.12 on, Python has a way to follow lines that nothing can switch off. */
const exact = !!python && spawnSync(python, ['-c', 'import sys; print(sys.version_info >= (3, 12))'], { encoding: 'utf8' }).stdout.trim() === 'True'
same('Python: an error whose text cannot be read, and prints when asked', {
  'a.py': 'class E(Exception):\n    def __str__(self):\n        print("str called")\n        raise RuntimeError("bad")\ndef f():\n    raise E()\ntry:\n    f()\nexcept E:\n    print("caught")\nprint("after")\n',
}, [python!, 'a.py'], { ...PY, letters: { 'a.py': '..NN.R.R.RR' } })

same('Python: replaced open, sleep and json', {
  'a.py': `import json, threading, time
from unittest.mock import mock_open, patch
def load(name):
    with open(name) as f:
        return f.read()
with patch("builtins.open", mock_open(read_data="x")) as m:
    print(load("f"))
    m.assert_called_once_with("f")
real = time.sleep
with patch("time.sleep") as s, patch("json.dumps", return_value="{}") as d:
    real(0.5)
    print(s.call_count, d.call_count)
print(threading.active_count())
`,
}, [python!, 'a.py'], PY)

same('Python: tracing goes on after a RecursionError and after another tracer', {
  'a.py': 'import sys\ndef f(n):\n    return f(n + 1)\ntry:\n    f(0)\nexcept RecursionError:\n    pass\ndef g():\n    return 5\nprint(g())\nsys.settrace(lambda *a: None)\nprint(g() + 1)\nsys.settrace(None)\nprint(sys.gettrace(), g() + 2)\n',
}, [python!, 'a.py'], { ...PY, letters: { /* Python calls the lambda, and tells nobody. */ 'a.py': exact ? '..R.R.R.RRURRR' : '..R.R.U.RUURRR' } })

same('Python: exit codes and uncaught errors', { 'a.py': 'import sys\nprint(1)\nsys.exit(3)\n' }, [python!, 'a.py'], PY)
