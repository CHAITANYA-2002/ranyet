import fs from 'node:fs'
import path from 'node:path'

/** A real library, copied into a test repository, and a short program that uses it. */
export interface Library { readonly name: string; readonly files: readonly [from: string, to: string][]; readonly main: string; readonly driver: string; readonly commonjs?: boolean }

export const nm = (p: string): string => path.resolve('node_modules', p)
const walk = (dir: string, to: string, keep: RegExp): [string, string][] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e): [string, string][] =>
  (e.isDirectory() ? walk(path.join(dir, e.name), `${to}/${e.name}`, keep) : keep.test(e.name) ? [[path.join(dir, e.name), `${to}/${e.name}`]] : []))

export const LIBRARIES: readonly Library[] = [
  {
    name: 'diff', main: 'main.mjs', files: walk(nm('diff/libesm'), 'src/diff', /\.js$/),
    driver: `import * as d from './src/diff/index.js'
d.diffLines('a\\nb\\nc', 'a\\nc\\nd'); d.diffWords('one two', 'one three'); d.diffChars('abc', 'abd'); d.diffJson({ a: 1 }, { a: 2 })
const p = d.createPatch('f', 'x\\ny\\n', 'x\\nz\\n'); d.applyPatch('x\\ny\\n', p); d.parsePatch(p)
try { d.applyPatch('nope', p) } catch {}`,
  },
  {
    name: 'acorn', main: 'main.mjs', files: [[nm('acorn/dist/acorn.mjs'), 'src/acorn.js']],
    driver: `import { parse } from './src/acorn.js'
const o = { ecmaVersion: 'latest', sourceType: 'module' }
parse('export const a = async (x = 1) => { for (const y of x) await y?.z ?? 3 }; class A { #p = 1; static { a() } }', o)
parse('let re = /a(?<n>b)+/u, t = \`x\${1}\`; label: while (1) { if (t) break label; else continue }', o); try { parse('let let = 1 1', o) } catch {}`,
  },
  {
    name: 'yaml', main: 'main.mjs', files: walk(nm('yaml/browser/dist'), 'src/yaml', /\.js$/),
    driver: `import { parse, stringify } from './src/yaml/index.js'
parse('a: 1\\nb: [x, "y", {z: 2}]\\nc: |\\n  text\\n  more\\nd: &r {e: 1}\\nf: *r\\n'); stringify({ a: [1, { b: 'x: y' }], c: null, d: 'multi\\nline' }); try { parse('a: [1') } catch {}`,
  },
  {
    name: 'mustache', main: 'main.mjs', files: [[nm('mustache/mustache.mjs'), 'src/mustache.js']],
    driver: `import M from './src/mustache.js'
M.render('{{#a}}{{b}}{{/a}} {{{c}}} {{^d}}no{{/d}} {{! x }}{{> p}}', { a: [{ b: 1 }, { b: '<' }], c: '&' }, { p: 'part {{c}}' }); try { M.render('{{#a}}') } catch {}`,
  },
  {
    name: 'semver', main: 'main.cjs', commonjs: true,
    files: ['classes', 'functions', 'internal', 'ranges'].flatMap((d) => walk(nm(`semver/${d}`), `src/semver/${d}`, /\.js$/)).concat([[nm('semver/index.js'), 'src/semver/index.js']]),
    driver: `const s = require('./src/semver/index.js')
s.satisfies('1.2.3', '^1.0.0 || >=3'); s.inc('1.2.3-beta.1', 'prerelease'); s.sort(['2.0.0', '1.0.0-a']); s.coerce('v3.4'); s.intersects('^1', '~1.2'); s.valid('x'); s.minVersion('>1.0'); s.subset('^1.2', '^1')`,
  },
  {
    name: 'commander', main: 'main.cjs', commonjs: true, files: walk(nm('commander/lib'), 'src/lib', /\.js$/).concat([[nm('commander/index.js'), 'src/index.js']]),
    driver: `const { Command } = require('./src/index.js')
const p = new Command(); p.exitOverride().configureOutput({ writeErr() {}, writeOut() {} }).option('-d, --debug [level]', 'x', 'low').argument('<file>').action(() => {})
p.command('sub <a>').option('--no-color').action(() => {}); p.parse(['node', 'x', 'f', '-d', 'high']); try { p.parse(['node', 'x', '--bad']) } catch {} p.helpInformation()`,
  },
  {
    name: 'router', main: 'main.cjs', commonjs: true,
    files: [...walk(nm('router'), 'src/router', /\.js$/), ...['parse', 'utils', 'formats', 'stringify'].map((f): [string, string] => [nm(`qs/lib/${f}.js`), `src/qs/${f}.js`])],
    driver: `const qs = require('./src/qs/parse.js'); qs('a[b]=1&c[]=2&d=3&d=4'); require('./src/qs/stringify.js')({ a: { b: [1, 2] }, c: null })
const Router = require('./src/router/index.js'); const r = Router(); r.get('/a/:id', (q, s, n) => n()); r.use('/b', (q, s, n) => n(new Error('x'))); r.param('id', (q, s, n) => n())
for (const url of ['/a/1', '/b/c', '/none']) r({ method: 'GET', url, headers: {} }, {}, () => {})`,
  },
  {
    name: 'ranyet', main: 'main.ts',
    files: [...['engine', 'analyze', 'instrument'].flatMap((d) => walk(path.resolve('src', d), `src/${d}`, /\.ts$/)), ...['text', 'types', 'paths'].map((f): [string, string] => [path.resolve(`src/${f}.ts`), `src/${f}.ts`])],
    driver: `import { analyzeJs } from './src/analyze/js.ts'
import { Store } from './src/engine/store.ts'
import { buildReport, neverText } from './src/engine/report.ts'
import { instrument } from './src/instrument/instrument.ts'
const store = new Store('/x', '', (f, t) => analyzeJs(f, t))
const text = 'const a = b ? c() : d?.e()\\nfunction f(x = 1) { if (x) return [\\n1,\\nx]\\nelse return () => x }\\nclass A { x = 1 }\\nfor (const k of []) k\\n'
store.update([{ path: 'a.ts', oldPath: null, status: 'untracked', text, baseText: '', language: 'js', twins: [] }])
let id = 0
const made = instrument({ url: '/x/a.ts', code: text, map: null }, { control: store.control(), disk: { read: () => text, same: () => false }, isFresh: () => false, nextId: () => ++id })
for (const s of made.scripts) store.add({ t: 'script', script: String(s.id), runtime: 'node', file: s.file, text: s.text, marks: s.marks })
store.add({ t: 'hit', script: '1', mark: 0, epoch: 1 }); store.mark()
neverText(buildReport(store.view(), { root: '', repo: '', command: '', base: '', epoch: 1, running: false, time: '' }))`,
  },
]
