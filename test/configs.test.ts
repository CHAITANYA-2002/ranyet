/** Build tools run copies of the user's config files under other names. Those lines ran, so "never" would be a lie. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { makeRepo, track, verdicts, type Repo } from './harness.ts'

const ESBUILD = JSON.stringify(path.resolve('node_modules/esbuild'))
const VITE = path.resolve('node_modules/vite/bin/vite.js')

async function withRepo(files: Record<string, string>, body: (repo: Repo) => Promise<void>): Promise<void> {
  const repo = makeRepo({ 'package.json': '{"type":"module"}' })
  try { repo.write(files); await body(repo) } finally { repo.dispose() }
}

test('Vite runs its config from node_modules/.vite-temp', () => withRepo({
  'index.html': '<script type="module" src="/a.js"></script>', 'a.js': 'console.log(1)\n',
  'vite.config.ts': 'const count: number = process.argv.length\nexport default () => {\n  if (count > 99) console.log(1)\n  return {}\n}\n',
}, async (repo) => {
  // Vite uses that folder only when the project has its own node_modules.
  fs.mkdirSync(path.join(repo.root, 'node_modules'))
  const { store, run } = await track(repo, process.execPath, [VITE, 'build'])
  assert.equal(run.status, 0, run.stderr)
  assert.equal(verdicts(store, 'vite.config.ts'), 'RRPR.')
}))

test('a config with words of the loader in front of its first line, as in Vite 7 and tsup', () => withRepo({
  'my.config.ts': 'const a: number = 1\nif (a > 1) {\n  console.log(a)\n}\nconsole.log("end")\n',
  'load.cjs': `const fs = require('fs'), Module = require('module'), file = require('path').resolve('my.config.ts')
const { code } = require(${ESBUILD}).transformSync('const __dir = "x";' + fs.readFileSync(file, 'utf8'), { loader: 'ts', format: 'cjs', sourcemap: 'inline', sourcefile: file })
new Module(file)._compile(code, file)\n`,
}, async (repo) => {
  const { store, run } = await track(repo, process.execPath, ['load.cjs'])
  assert.equal(run.stdout, 'end\n')
  assert.equal(verdicts(store, 'my.config.ts'), 'RRN.R')
}))

test('Next.js runs next.config.ts as next.config.compiled.js without a map: unsure, never "never"', () => withRepo({
  'next.config.ts': 'const dir: string = "x"\nexport default { distDir: dir }\n',
  'next.config.other.js': 'export default 1\n',
  'load.cjs': `const fs = require('fs'), Module = require('module'), file = require('path').resolve('next.config.compiled.js')
const { code } = require(${ESBUILD}).transformSync(fs.readFileSync('next.config.ts', 'utf8'), { loader: 'ts', format: 'cjs' })
new Module(file)._compile(code, file)\n`,
}, async (repo) => {
  const { store } = await track(repo, process.execPath, ['load.cjs'])
  assert.equal(verdicts(store, 'next.config.ts'), 'UU')
  assert.equal(verdicts(store, 'next.config.other.js'), 'N')
}))
