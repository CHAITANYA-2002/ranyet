/** Builds whose names or maps are unusual. Their code must be tied to the right file, or be called unclear. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { transformSync } from 'esbuild'
import { encode } from '@jridgewell/sourcemap-codec'
import { TraceMap, decodedMappings } from '@jridgewell/trace-mapping'
import type { Control } from '../src/types.ts'
import { holdsOwn, isLibrary, matchByText, matchFile, sourceName } from '../src/instrument/names.ts'
import { makeRepo, track, verdicts } from './harness.ts'
import { verdict } from './core.ts'

const control = (files: Record<string, string[]>): Control => ({ epoch: 1, root: '/repo', cwd: '', files: Object.fromEntries(Object.entries(files).map(([f, twins]) => [f, { hash: '', ranges: [], long: [], twins }])) })
const disk = (files: Record<string, string>) => ({ read: (f: string) => files[f.replace(/\\/g, '/').replace(/^\/repo\//, '')] ?? null, same: () => false })
const APP = 'const a = 1\nconst b = a + 2\nconsole.log(a, b)\n'

test('an absolute sourceRoot replaces the folder of the script', () => {
  assert.equal(sourceName('index.ts', '/app/src/', '/app/dist/index.js'), '/app/src/index.ts')
  assert.equal(sourceName('index.ts', 'C:\\app\\src\\', 'C:/app/dist/index.js'), 'C:/app/src/index.ts')
  assert.equal(sourceName('../src/index.ts', '', '/app/dist/index.js'), '/app/src/index.ts')
})

test('an address with a prefix is matched by its text, or is unclear', () => {
  const files = { 'public/app.js': APP, 'other/app.js': 'x()\ny()\nz()\n', 'app/composables/count.ts': APP }
  const c = control({ 'public/app.js': ['other/app.js'], 'app/composables/count.ts': [] })
  assert.deepEqual(matchByText('http://localhost:1/assets/app.js', APP, c, disk(files)), { file: 'public/app.js' })
  assert.deepEqual(matchByText('http://localhost:1/_nuxt/composables/count.ts', APP, c, disk(files)), { file: 'app/composables/count.ts' })
  assert.equal(matchByText('http://localhost:1/assets/app.js', files['other/app.js'], c, disk(files)), null)
  assert.equal(matchByText('http://localhost:1/assets/app.js', 'something()\nelse()\n', c, disk(files)), null)
  assert.deepEqual(matchByText('http://localhost:1/assets/app.js', null, c, disk(files)), { unclear: ['public/app.js'] })
  const twice = { 'a/app.js': APP, 'b/app.js': APP }
  assert.deepEqual(matchByText('http://localhost:1/x/app.js', APP, control({ 'a/app.js': ['b/app.js'], 'b/app.js': ['a/app.js'] }), disk(twice)), { unclear: ['a/app.js', 'b/app.js'] })
})

test('bundles that Vite makes of packages: only those with a changed file in them count', () => {
  const at = 'http://localhost:1/node_modules/.vite/deps/lib.js?v=1'
  const own = ['packages/lib/src/index.ts']
  assert.equal(holdsOwn('/node_modules/.vite/deps/lib.js', '//#region ../../packages/lib/src/index.ts\nfunction a() {}\n', own), true)
  assert.equal(holdsOwn('/app/node_modules/.vite/deps_ssr/chunk-1.js', '// ../../packages/lib/src/index.ts\r\nfunction a() {}\r\n', own), true)
  assert.equal(holdsOwn('/node_modules/.vite/deps/react.js', '// node_modules/react/index.ts\nfunction a() {}\n', own), false)
  assert.equal(holdsOwn('/node_modules/react/index.js', '// ../../packages/lib/src/index.ts\n', own), false)
  assert.ok(isLibrary('/node_modules/.vite/deps/lib.js'))
  // Two folders above the one that is served.
  const name = sourceName('../../../../../packages/lib/src/index.ts', '', at)
  assert.equal(name, '../../packages/lib/src/index.ts')
  assert.deepEqual(matchFile(name, APP, control({ 'packages/lib/src/index.ts': [] }), disk({ 'packages/lib/src/index.ts': APP })), { file: 'packages/lib/src/index.ts' })
  assert.equal(matchFile(name, 'somebody(else)\nwrote(this)\n', control({ 'packages/lib/src/index.ts': [] }), disk({ 'packages/lib/src/index.ts': APP })), null)
  assert.equal(sourceName('../../react/index.js', '', at), 'http://localhost:1/node_modules/react/index.js')
})

test('names with accents in another form, as some Mac disks give them', () => {
  const c = control({ 'src/caf\u00e9.js': [] })
  assert.deepEqual(matchFile('/repo/src/cafe\u0301.js', null, c, { read: () => null, same: () => true }), { file: 'src/caf\u00e9.js' })
})

test('builds with a foreign sourceRoot or in a moved folder', async () => {
  const repo = makeRepo({ 'package.json': '{}' })
  try {
    const text = 'const greet = (n: string): string => n.toUpperCase()\nconsole.log(greet("ran"))\nif (greet("a") === "b")\n  console.log("no")\n'
    const build = (options: object) => transformSync(text, { loader: 'ts', format: 'cjs', sourcemap: 'inline', ...options }).code
    repo.write({
      'src/a.ts': text, 'src/b.ts': text.replace('ran', 'two'), 'src/c.ts': text.replace('ran', 'three'),
      'out/a.js': build({ sourcefile: 'a.ts', sourceRoot: path.join(repo.root, 'src') }),
      'out/b.js': build({ sourcefile: 'b.ts', sourceRoot: '/app/src' }).replace('ran', 'two'),
      'out/release/v1/c.js': build({ sourcefile: '../src/c.ts', sourcesContent: false }).replace('ran', 'three'),
      'run.cjs': "require('./out/a.js'); require('./out/b.js'); require('./out/release/v1/c.js')\n",
    })
    const { store, run } = await track(repo, process.execPath, ['run.cjs'])
    assert.equal(run.stdout, 'RAN\nTWO\nTHREE\n', run.stderr)
    assert.equal(verdicts(store, 'src/a.ts'), 'RRRN')
    assert.doesNotMatch(verdicts(store, 'src/b.ts'), /^N|^.N/)
    assert.equal(verdicts(store, 'src/c.ts'), 'UUUU')
  } finally { repo.dispose() }
})

test('a map with an entry for every character is no sign of a minified build', () => {
  const text = 'function total(items) {\n  const amount = items.length\n  if (amount > 5)\n    return "many"\n  return String(amount)\n}\ntotal([1])\n'
  const { code, map } = transformSync(text, { loader: 'ts', sourcemap: 'external', sourcefile: '/repo/a.js' })
  const rows = code.split('\n')
  const dense = decodedMappings(new TraceMap(map)).map((line, i) => line.flatMap((s, n) => Array.from({ length: (line[n + 1]?.[0] ?? rows[i]!.length) - s[0] }, (_, k) => [s[0] + k, ...s.slice(1)])))
  assert.equal(verdict('a.js', text, { code, map: JSON.stringify({ ...JSON.parse(map), mappings: encode(dense as never) }) }).letters, '.RRNR.R.')
})

test('counters and helpers of other tools are no sign of a minified build', () => {
  const text = 'import { value } from "./x"\nfunction total(items) {\n  const amount = items.length\n  if (amount > 5) {\n    return "many"\n  }\n  return String(amount)\n}\ntotal([1])\n'
  // Each statement starts with a short-named counter that maps to the word behind it, as istanbul does it.
  const rows = text.split('\n')
  const lines = rows.map((r) => (/^import/.test(r) ? 'var e,t,r,n,o;' : /^\s*(\}|$|function)/.test(r) ? r : r.replace(/^(\s*)/, '$1cov_1().s[0]++;')))
  const mappings = lines.map((r, i) => {
    const old = rows[i]!.search(/\S/)
    if (old < 0) return []
    return i === 0 ? [0, 4, 6, 8, 10, 12].map((c) => [c, 0, 0, 0]) : /cov_1/.test(r) ? [[old, 0, i, old], [old + 8, 0, i, old], [old + 15, 0, i, old]] : [[old, 0, i, old]]
  })
  const map = JSON.stringify({ version: 3, sources: ['/repo/a.js'], sourcesContent: [text], names: [], mappings: encode(mappings as never) })
  assert.equal(verdict('a.js', text, { code: `${lines.join('\n')}\nfunction cov_1(){return{s:[0]}}`, map }).letters, '..RRN.R.R.')
})
