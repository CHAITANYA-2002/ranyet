/** Web projects of different kinds, each opened in a real hidden browser. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findBrowser } from '../src/browser/launch.ts'
import { ask } from '../src/browser/local.ts'
import { PageFinder } from '../src/run/page.ts'
import { Session } from '../src/run/session.ts'
import { makeRepo, type Repo } from './harness.ts'

const skip = !findBrowser() && 'no browser installed'
const node = process.execPath
const VITE = path.resolve('node_modules/vite/bin/vite.js')

interface Web { readonly session: Session; page(code: string): Promise<unknown>; letters(file: string): string; until(what: string, check: () => unknown): Promise<void>; status(file: string): string | undefined }

async function open(repo: Repo, port: number, command: string[], options: { folder?: string; https?: boolean }, body: (web: Web) => Promise<void>): Promise<void> {
  const url = `${options.https ? 'https' : 'http'}://localhost:${port}/`
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-prof-'))
  const session = await Session.open({ cwd: path.join(repo.root, options.folder ?? ''), command })
  let out = ''
  try {
    void session.start((c) => { out += c }).catch(() => null)
    const until = async (what: string, check: () => unknown) => {
      for (let i = 0; i < 150; i++) { if (await Promise.resolve(check()).catch(() => false)) return; await new Promise((r) => setTimeout(r, 100)) }
      assert.fail(`Timed out: ${what}\n${out}\n${JSON.stringify(session.report().files.map((f) => [f.path, f.status, f.why, f.counts]))}`)
    }
    await until('server', () => ask(url, { timeout: 5000 }).then(() => true))
    const { cdp, tracker } = await session.openBrowser(url, null, { profile, headless: true })
    const target = await tracker.pageSession(`localhost:${port}`)
    const page = async (expression: string) => (await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, target)).result?.value
    const L = { ran: 'R', partial: 'P', never: 'N', unsure: 'U', neutral: '.' } as const
    const file = (name: string) => session.report().files.find((f) => f.path === name)
    await body({
      session, page, until, status: (name) => file(name)?.status,
      letters: (name) => (file(name)?.hunks ?? []).flatMap((h) => h.rows.filter((r) => r.k === 'add').map((r) => L[r.s ?? 'neutral'])).join(''),
    })
  } finally {
    await session.close()
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
}

const vite = (port: number) => [node, VITE, '--port', String(port), '--strictPort']
const html = (src: string, body = '') => `<!doctype html><html><head><link rel="icon" href="data:,"></head><body>${body}<script type="module" src="${src}"></script></body></html>`
const repoWith = (files: Record<string, string>) => {
  const repo = makeRepo({ 'package.json': '{"type":"module"}' })
  fs.symlinkSync(path.resolve('node_modules'), path.join(repo.root, 'node_modules'), 'junction')
  repo.write(files)
  return repo
}

test('Vite: plain JavaScript, dynamic imports, hot reload code, workers and odd folder names', { skip }, async () => {
  const repo = repoWith({
    'index.html': html('/src/main.js'),
    'src/main.js': `window.first = 1
import './my comps/x.ts'
import './café/x.ts'
if (import.meta.hot) import.meta.hot.accept()
const routes = [
  { path: '/', load: () => 1 },
  { path: '/about', load: () => import('./about.js') },
]
const page = await import('./about.js')
window.about = page.default
window.unused = () => {
  return routes
}
new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }).onmessage = (e) => { window.answer = e.data }
`,
    'src/my comps/x.ts': 'const a: number = 1\nObject.assign(window, { a })\n',
    'src/café/x.ts': 'const b: number = 1\nObject.assign(window, { b })\n',
    'src/about.js': 'export default 5\n',
    'src/worker.js': 'const double = (n) => n * 2\npostMessage(double(4))\nfunction never() {\n  return 1\n}\nself.never = never\n',
  })
  try {
    await open(repo, 5621, vite(5621), {}, async ({ page, letters, until }) => {
      await until('worker answered', async () => (await page('window.answer')) === 8)
      await until('worker followed', () => letters('src/worker.js')[1] === 'R')
      const main = letters('src/main.js')
      assert.equal(main.replace(/U/g, 'R'), 'R..RRPP.RRRN.R'.replace('PP', 'PP'), main)
      assert.equal(main[0], 'R')
      assert.equal(main[8], 'R')
      assert.equal(letters('src/my comps/x.ts') + letters('src/café/x.ts'), 'RRRR')
      assert.equal(letters('src/about.js'), 'R')
      assert.equal(letters('src/worker.js'), 'RR.N.R')
    })
  } finally { repo.dispose() }
})

test('Vite: the first line of files that use import.meta.env or import.meta.hot', { skip }, async () => {
  const repo = repoWith({ 'index.html': html('/src/main.ts') })
  try {
    repo.write({
      'src/main.ts': "import type { A } from './types'\nimport { b } from './hot'\n\nconst API: string = import.meta.env.VITE_NONE ?? 'http://x'\nconst mode: A = import.meta.env.MODE ? API : 'none'\ndocument.title = mode + b\n",
      'src/hot.ts': "const c: number = Date.now() > 1 ? 1 : 2\nexport const b = c\nif (import.meta.hot) import.meta.hot.accept()\nif (!import.meta.env) document.title = 'x'\n",
      'src/types.ts': 'export type A = string\n',
    })
    await open(repo, 5626, vite(5626), {}, async ({ page, letters, until }) => {
      await until('ran', async () => (await page('document.title')) === 'http://x1')
      await until('followed', () => letters('src/main.ts')[5] === 'R')
      assert.equal(letters('src/main.ts'), '...RPR')
      assert.equal(letters('src/hot.ts'), 'PRRP')
    })
  } finally { repo.dispose() }
})

test('two apps with the same file: only the one that runs lights up', { skip }, async () => {
  const code = "const title = 'Shop'\ndocument.body.append(title)\n"
  const repo = repoWith({ 'apps/web/index.html': html('/src/App.js'), 'apps/admin/index.html': html('/src/App.js') })
  try {
    repo.write({ 'apps/web/src/App.js': code, 'apps/admin/src/App.js': code })
    await open(repo, 5622, vite(5622), { folder: 'apps/web' }, async ({ page, letters, until }) => {
      await until('rendered', async () => String(await page('document.body.innerText')).includes('Shop'))
      await until('web lit', () => letters('apps/web/src/App.js') === 'RR')
      assert.doesNotMatch(letters('apps/admin/src/App.js'), /[RP]/)
    })
  } finally { repo.dispose() }
})

test('a page of plain files, without any build tool', { skip }, async () => {
  const repo = repoWith({
    'server.cjs': `require('http').createServer((q, r) => {
  const f = q.url === '/' ? 'index.html' : q.url.slice(1)
  try { r.setHeader('content-type', f.endsWith('.js') ? 'text/javascript' : 'text/html').end(require('fs').readFileSync('public/' + f)) } catch { r.statusCode = 404; r.end() }
}).listen(5623)
`,
    'public/index.html': '<!doctype html><button id="b">x</button><script src="/app.js"></script>',
    'public/app.js': "function add(a, b) {\n  return a + b\n}\nfunction broken() {\n  return add(1)\n}\ndocument.querySelector('#b').onclick = () => {\n  document.title = add(1, 2)\n}\n",
  })
  try {
    await open(repo, 5623, [node, 'server.cjs'], {}, async ({ page, letters, until }) => {
      await until('loaded', () => letters('public/app.js')[6] === 'R')
      assert.equal(letters('public/app.js'), '.N..N.RN.')
      await page("document.querySelector('#b').click()")
      await until('clicked', () => letters('public/app.js') === '.R..N.RR.')
      assert.match(letters('server.cjs'), /^R/)
    })
  } finally { repo.dispose() }
})

test('webpack without source maps: untouched code is followed, for changed code it says "cannot tell" and why', { skip }, async () => {
  const repo = repoWith({
    'src/index.js': "import { y } from './b.js'\nimport './plain.js'\nconst x = [1, 2].map((n) => n * 2)\ndocument.title = 'done' + x + y\n",
    'src/b.js': 'export const y = 1\n',
    'src/plain.js': "const words = ['a', 'b']\nif (words.length > 5)\n  document.title = 'never'\nwindow.words = words\n",
    'server.mjs': `import http from 'node:http'
import fs from 'node:fs'
import webpack from 'webpack'
webpack({ mode: 'development', entry: './src/index.js' }, () => http.createServer((q, r) => (q.url === '/' ? r.setHeader('content-type', 'text/html').end('<script src="/main.js"></script>') : r.setHeader('content-type', 'text/javascript').end(fs.readFileSync('dist/main.js')))).listen(5624))
`,
  })
  try {
    await open(repo, 5624, [node, 'server.mjs'], {}, async ({ page, letters, until, session }) => {
      await until('ran', async () => String(await page('document.title')).startsWith('done'))
      await until('told', () => session.report().files.find((f) => f.path === 'src/index.js')?.why)
      assert.doesNotMatch(letters('src/index.js'), /[NRP]/)
      assert.equal(letters('src/plain.js'), 'RRNR')
    })
  } finally { repo.dispose() }
})

test('addresses with a prefix that is no folder: a static server and the base of Vite', { skip }, async () => {
  const code = (name: string) => `const parts = ['${name}', 'x']\nif (parts.length > 5)\n  document.title = 'never'\ndocument.title = parts.join('-')\n`
  const repo = repoWith({
    'server.cjs': `require('http').createServer((q, r) => (q.url === '/' ? r.setHeader('content-type', 'text/html').end('<script src="/assets/app.js"></script>') : r.setHeader('content-type', 'text/javascript').end(require('fs').readFileSync('public/' + q.url.replace('/assets/', ''))))).listen(5627)\n`,
    'apps/web/index.html': html('/src/main.ts'), 'apps/web/vite.config.js': "export default { base: '/app/' }\n", 'apps/other/src/main.ts': 'other()\n',
  })
  try {
    repo.write({ 'public/app.js': code('static') })
    await open(repo, 5627, [node, 'server.cjs'], {}, async ({ letters, until }) => { await until('static file', () => letters('public/app.js') === 'RRNR') })
    repo.write({ 'apps/web/src/main.ts': code('vite').replace('parts =', 'parts: string[] =') })
    await open(repo, 5628, vite(5628), { folder: 'apps/web' }, async ({ page, letters, until }) => {
      await page("location.href = '/app/'")
      await until('module below the base', () => letters('apps/web/src/main.ts') === 'RRNR')
    })
  } finally { repo.dispose() }
})

test('Vite: a linked package that it bundles ahead of time', { skip }, async () => {
  const repo = makeRepo({
    'app/package.json': '{"type":"module"}', 'app/vite.config.js': "export default { optimizeDeps: { include: ['lib'] } }\n",
    'app/index.html': '<!doctype html><script type="module" src="/main.js"></script>', 'app/main.js': "import { label } from 'lib'\ndocument.title = label(1)\n",
    'lib/package.json': '{"name":"lib","version":"1.0.0","type":"module","main":"index.js"}',
  })
  try {
    fs.mkdirSync(path.join(repo.root, 'app/node_modules'))
    fs.symlinkSync(path.join(repo.root, 'lib'), path.join(repo.root, 'app/node_modules/lib'), 'junction')
    repo.write({ 'lib/index.js': "export function label(n) {\n  if (n > 5)\n    return 'never'\n  return 'small'\n}\n" })
    await open(repo, 5629, vite(5629), { folder: 'app' }, async ({ page, letters, until }) => {
      await until('package ran', async () => (await page('document.title')) === 'small')
      await until('package followed', () => letters('lib/index.js') === '.RNR.')
    })
  } finally { repo.dispose() }
})

test('https with a home-made certificate', { skip }, async (t) => {
  const repo = repoWith({
    'server.cjs': `const fs = require('fs')
require('https').createServer({ key: fs.readFileSync('key.pem'), cert: fs.readFileSync('cert.pem') }, (q, r) => (q.url === '/' ? r.setHeader('content-type', 'text/html').end('<script src="/app.js"></script>') : r.setHeader('content-type', 'text/javascript').end(fs.readFileSync('app.js')))).listen(5625)
`,
    'app.js': "document.title = 'secure'\n",
  })
  try {
    try { execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'key.pem', '-out', 'cert.pem', '-days', '2', '-subj', '/CN=localhost'], { cwd: repo.root, stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } }) } catch { t.skip('no openssl'); return }
    await open(repo, 5625, [node, 'server.cjs'], { https: true }, async ({ letters, until }) => { await until('lit', () => letters('app.js') === 'R') })
  } finally { repo.dispose() }
})

test('finding the page: each port is asked once, and an API is not mistaken for the app', async () => {
  const http = await import('node:http')
  const seen: string[] = []
  const serve = (port: number, name: string, status: number, type: string) => new Promise<import('node:http').Server>((resolve) => {
    const s = http.createServer((q, r) => { seen.push(`${name} ${q.url}`); r.writeHead(status, { 'content-type': type }).end('x') }).listen(port, () => resolve(s))
  })
  const servers = [await serve(5631, 'json', 200, 'application/json'), await serve(5632, 'express', 404, 'text/html; charset=utf-8')]
  let over = false
  const finder = new PageFinder(() => over)
  finder.add(5631)
  finder.add(5632)
  finder.add(5631)
  setTimeout(() => void serve(5633, 'web', 200, 'text/html').then((s) => { servers.push(s); finder.add(5633) }), 2500)
  const { url } = await finder.find()
  over = true
  servers.forEach((s) => { s.close(); s.closeAllConnections() })
  assert.equal(url, 'http://localhost:5633/')
  // The first two are asked side by side, so either can come first.
  assert.deepEqual([...seen].sort(), ['express /', 'json /', 'web /'])
})
