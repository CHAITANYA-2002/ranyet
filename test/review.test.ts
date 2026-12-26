/** Wrong verdicts that a review found, each with the program that showed it. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { transformSync } from 'esbuild'
import { makeRepo, track, verdicts } from './harness.ts'
import { table, verdict } from './core.ts'

const check = (name: string, spec: string) => test(name, () => {
  const rows = spec.replace(/^\n/, '').replace(/\n\s*$/, '').split('\n')
  const text = rows.map((r) => r.slice(2)).join('\n')
  const { letters, code } = verdict('a.js', text)
  assert.deepEqual(table(text, letters), rows, code)
})

check('do-while: the test after a break did not run', `
R let tries = 0
. function hasMore() {
N   return ++tries < 5
. }
. function first(list) {
R   do {
R     if (list.length) break
N   } while (hasMore())
R   return list[0]
. }
R first([1])
`)
check('one side of a condition fails halfway, another call takes the other side', `
R const seen = []
. function fetchName(id) {
R   if (id === 7) throw new Error('404')
N   return 'n' + id
. }
. function load(id) {
R   const user = id > 0
R     ? {
R         name: fetchName(id),
N         role: seen.push('role'),
N         plan: 'free',
.       }
R     : null
R   return user
. }
R try { load(7) } catch {}
R load(0)
`)
check('a default value over several lines that was not needed', `
P function opts(o = {
N   retries: 3,
N   url: String('x'),
. }) {
R   return o
. }
R opts({})
`)
check('one side of a condition over several lines, completed', `
. function load(id) {
R   return id && [
R     id,
R     'x',
R     String(id)
R       .trim(),
.   ]
. }
R load(1)
`)

test('invisible line separators do not shift the lines below', () => {
  const text = 'const text = "a\u2028b"\nfunction go(n) {\n  if (n > 1)\n    return "never"\n  return text // \u2029\n}\ngo(0)\n'
  assert.equal(verdict('a.js', text).letters, 'R.RNR.R.')
})

test('a statement that the build tool left out did not run', () => {
  const text = "function audit(w) {\n  console.debug('x')\n  w.n = 1\n  return w\n}\nconst r = audit({})\nr.n = 2\n"
  const { code, map } = transformSync(text, { sourcemap: 'external', sourcefile: '/repo/a.js', drop: ['console'] })
  assert.equal(verdict('a.js', text, { code, map }).letters[1], 'U')
})

test('a function that nothing in the file calls: only in a module can a build have dropped it', () => {
  const body = 'function save(n) {\n  document.title = n\n}\nconst used = 1\n'
  // The build that ran holds nothing of the function.
  const built = (text: string) => transformSync(text, { sourcemap: 'external', sourcefile: '/repo/a.js' }).code.replace(/function save[^]*?\n\}\n/, (all) => all.replace(/[^\n]/g, ' '))
  const map = (text: string) => transformSync(text, { sourcemap: 'external', sourcefile: '/repo/a.js' }).map
  assert.equal(verdict('a.js', body, { code: built(body), map: map(body) }).letters[1], 'U')
  const module = `${body}export { used }\n`
  assert.equal(verdict('a.js', module, { code: built(module), map: map(module) }, (c) => vm.runInThisContext(`(function(){${c.replace(/export \{[^}]*\};?/, '')}\n})()`)).letters[1], 'N')
})

test('scripts that are run for their value keep it', () => {
  for (const [text, value] of [['5 + 1\nvar x = 1\nlet y = 2', 6], ['[1, 2].length\nconst u = String(\n  1\n)', 2], ['if (Date.now() > 5) {\n  Math.max(\n    1,\n    2,\n  )\n}', 2], ['if (Date.now() > 5) 7\nfunction f() {}', 7]] as const) {
    const { result, code } = verdict('a.js', text, { code: text, keepsValue: true }, (c) => vm.runInNewContext(c))
    assert.equal(result, value, code)
  }
})

test('Windows line endings and byte order marks', async () => {
  const text = "const a = 1\r\nif (a > 1)\r\n  console.log('no')\r\nconsole.log('yes')\r\n"
  const repo = makeRepo({ 'package.json': '{}' })
  try {
    repo.write({ 'a.cjs': text, 'b.mjs': text, 'c.cjs': `\uFEFF${text}`, 'd.mjs': `\uFEFF${text}`, 'all.mjs': "import './a.cjs'\nimport './b.mjs'\nimport './c.cjs'\nimport './d.mjs'\n" })
    const { store, run } = await track(repo, process.execPath, ['all.mjs'])
    assert.equal(run.stdout, 'yes\n'.repeat(4), run.stderr)
    for (const f of ['a.cjs', 'b.mjs', 'c.cjs', 'd.mjs']) assert.equal(verdicts(store, f), 'RRNR', f)
  } finally { repo.dispose() }
})
