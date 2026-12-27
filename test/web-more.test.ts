/** Scripts that reach the page in unusual ways, each tried in a real hidden browser. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { findBrowser } from '../src/browser/launch.ts'
import { ask } from '../src/browser/local.ts'
import { Session } from '../src/run/session.ts'
import { makeRepo, type Repo } from './harness.ts'

const skip = !findBrowser() && 'no browser installed'
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const newProfile = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ld-prof-'))
const remove = (folder: string) => { try { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch { /* a slow browser still writes to it: it is a temporary folder */ } }
/** A browser that is still closing would take the next start for a new window of its own. */
const isInUse = (profile: string) => ['lockfile', 'SingletonLock'].some((n) => fs.lstatSync(path.join(profile, n), { throwIfNoEntry: false }))

interface Web { readonly session: Session; page(code: string): Promise<any>; reload(): Promise<void>; letters(file: string): string; why(file: string): string; status(file: string): string | undefined; until(what: string, check: () => unknown): Promise<void> }

async function open(repo: Repo, port: number, command: string[], body: (web: Web) => Promise<void>, profile?: string): Promise<void> {
  const url = `http://localhost:${port}/`
  const folder = profile ?? newProfile()
  const session = await Session.open({ cwd: repo.root, command })
  let out = ''
  try {
    void session.start((c) => { out += c }).catch(() => null)
    const until = async (what: string, check: () => unknown) => {
      for (let i = 0; i < 150; i++) { if (await Promise.resolve(check()).catch(() => false)) return; await pause(100) }
      assert.fail(`Timed out: ${what}\n${out}\n${JSON.stringify(session.report().files.map((f) => [f.path, f.status, f.why, f.counts]))}`)
    }
    await until('server', () => ask(url, { timeout: 5000 }).then(() => true))
    const { cdp, tracker } = await session.openBrowser(url, null, { profile: folder, headless: true })
    const target = await tracker.pageSession(`localhost:${port}`)
    const page = async (expression: string) => { const a = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, target); return a.exceptionDetails ? `failed: ${a.exceptionDetails.exception?.description}` : a.result?.value }
    const L = { ran: 'R', partial: 'P', never: 'N', unsure: 'U', neutral: '.' } as const
    const file = (name: string) => session.report().files.find((f) => f.path === name)
    await until('page', async () => (await page(`location.port === '${port}' && document.readyState === "complete"`)) === true)
    await body({
      session, page, until, status: (name) => file(name)?.status, why: (name) => file(name)?.why ?? '',
      reload: async () => { await page('window.isOld = 1'); await cdp.send('Page.reload', {}, target); await until('reload', async () => (await page('!window.isOld && document.readyState === "complete"')) === true) },
      letters: (name) => (file(name)?.hunks ?? []).flatMap((h) => h.rows.filter((r) => r.k === 'add').map((r) => L[r.s ?? 'neutral'])).join(''),
    })
    // An orderly end, so that the browser writes down what the next run should find.
    if (profile) {
      await cdp.send('Browser.close').catch(() => null)
      for (let i = 0; i < 200 && isInUse(profile); i++) await pause(100)
    }
  } finally {
    await session.close()
    if (!profile) remove(folder)
  }
}

/** Serves the folder `public`. `special` is code that may answer first and then returns true. */
const server = (port: number, special = '') => `const fs = require('fs')
require('http').createServer(async (q, r) => {
  const name = q.url.split('?')[0]
  ${special}
  const file = 'public' + (name === '/' ? '/index.html' : name)
  if (!fs.existsSync(file)) { r.statusCode = 404; return r.end() }
  r.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : 'text/html').end(fs.readFileSync(file))
}).listen(${port})
`
const start = [process.execPath, 'server.cjs']
/** Everything but `changed` is part of the first commit. */
const repoWith = (before: Record<string, string>, changed: Record<string, string>): Repo => {
  const repo = makeRepo(before)
  repo.write(changed)
  return repo
}
/** Two lines that run and a function that nobody calls. */
const script = (name: string) => `window.${name} = 1\nfunction ${name}Never() {\n  return '${name}'\n}\nwindow.${name}Never = ${name}Never\n`
const sha = (text: string) => `sha384-${createHash('sha384').update(text).digest('base64')}`

test('scripts whose bytes the page checks run untouched, and are unsure', { skip }, async () => {
  const names = ['tag', 'late', 'mapped', 'added', 'plain']
  const html = `<!doctype html><script type="importmap">{"integrity":{"/mapped.js":"${sha(script('mapped'))}"}}</script>
<script src="/plain.js"></script><script src='/tag.js?a=1&amp;b=2' integrity='${sha(script('tag'))}'></script><script type="module">import '/mapped.js'</script>`
  const rest = `<script src="late.js" integrity=${sha(script('late'))}></script><script>
const s = document.createElement('script'); s.src = '/added.js'; s.integrity = '${sha(script('added'))}'; document.head.append(s)</script>`
  const repo = repoWith({
    // The page arrives in two parts. The first one must be shown before the second is there.
    'server.cjs': server(5664, `if (name === '/') { r.setHeader('content-type', 'text/html').write(${JSON.stringify(html)}); await new Promise((d) => setTimeout(d, 700)); return r.end(${JSON.stringify(rest)}) }`),
  }, Object.fromEntries(names.map((n) => [`public/${n}.js`, script(n)])))
  try {
    await open(repo, 5664, start, async ({ page, letters, why, until }) => {
      await until('all ran', async () => (await page(`JSON.stringify([${names.map((n) => `window.${n}`)}])`)) === '[1,1,1,1,1]')
      await until('followed', () => letters('public/plain.js') === 'R.N.R')
      for (const n of names.slice(0, 4)) { assert.equal(letters(`public/${n}.js`), 'U.U.U', n); assert.match(why(`public/${n}.js`), /exact bytes/) }
    })
  } finally { repo.dispose() }
})

test('a script that the page refused is unsure, and works after a reload', { skip }, async () => {
  const add = `const s = document.createElement('script'); s.src = '/gone.js'; s.integrity = '${sha(script('gone'))}'; document.head.append(s); s.remove()`
  const repo = repoWith({ 'server.cjs': server(5665), 'public/index.html': `<!doctype html><script>${add}</script>` }, { 'public/gone.js': script('gone') })
  try {
    await open(repo, 5665, start, async ({ page, letters, until, reload }) => {
      await until('told', () => letters('public/gone.js') === 'U.U.U')
      await reload()
      await until('ran', async () => (await page('window.gone')) === 1)
    })
  } finally { repo.dispose() }
})

test('scripts that are not UTF-8 arrive byte for byte', { skip }, async () => {
  const special = `if (name === '/named.js') { return r.setHeader('content-type', 'text/javascript; charset=iso-8859-1').end(fs.readFileSync('public/named.js')) }`
  const repo = repoWith({
    'server.cjs': server(5666, special),
    'public/index.html': '<!doctype html><meta charset="iso-8859-1"><script src="/latin.js"></script><script src="/named.js"></script><script src="/utf.js"></script><script src="/plain.js"></script>',
  }, { 'public/plain.js': script('plain'), 'public/utf.js': 'window.utf = "caf\u00e9"\nwindow.other = () => 1\n' })
  for (const n of ['latin', 'named']) fs.writeFileSync(path.join(repo.root, `public/${n}.js`), Buffer.from(`window.${n} = "caf\u00e9"\n`, 'latin1'))
  try {
    await open(repo, 5666, start, async ({ page, letters, why, until }) => {
      await until('followed', () => letters('public/plain.js') === 'R.N.R')
      assert.equal(await page('window.latin + window.named'), 'caf\u00e9caf\u00e9')
      // The browser reads this one as Latin-1, with and without ranyet.
      assert.equal(await page('window.utf'), 'caf\u00c3\u00a9')
      assert.equal(letters('public/utf.js'), 'RP')
      for (const n of ['latin', 'named']) { assert.equal(letters(`public/${n}.js`), 'U'); assert.match(why(`public/${n}.js`), /UTF-8/) }
    })
  } finally { repo.dispose() }
})

const WORKER = `self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))
`
const PAGE = '<!doctype html><title>fine</title><script>navigator.serviceWorker.register("/sw.js")</script><script src="/b.js"></script>'

test('behind a service worker: edits are followed, downloads as data stay as they are', { skip }, async () => {
  const repo = repoWith({
    'server.cjs': server(5667), 'public/index.html': PAGE,
    'public/sw.js': `${WORKER}self.addEventListener('fetch', (e) => { if (e.request.url.endsWith('.js')) e.respondWith(fetch(e.request)) })\n`,
  }, { 'public/b.js': script('b'), 'public/data.js': script('data') })
  try {
    await open(repo, 5667, start, async ({ page, letters, why, until, reload }) => {
      await until('taken over', async () => (await page('!!navigator.serviceWorker.controller')) === true)
      repo.write({ 'public/b.js': `window.fresh = 'new'\n${script('b')}` })
      await until('edit seen', () => letters('public/b.js').length === 6)
      await reload()
      assert.equal(await page('window.fresh'), 'new')
      await until('followed', () => letters('public/b.js') === 'RR.N.R')
      assert.equal(await page(`fetch('/data.js').then((r) => r.text())`), script('data'))
      await until('told', () => letters('public/data.js') === 'U.U.U')
      assert.match(why('public/data.js'), /as data/)
    })
  } finally { repo.dispose() }
})

test('code that a service worker kept from an earlier run lights up nothing', { skip }, async () => {
  const caching = `${WORKER}self.addEventListener('fetch', (e) => {
  if (!e.request.url.endsWith('/b.js')) return
  e.respondWith(caches.open('v1').then(async (c) => {
    const old = await c.match(e.request)
    if (old) return old
    const answer = await fetch(e.request)
    await c.put(e.request, answer.clone())
    return answer
  }))
})
self.addEventListener('message', (e) => { e.source.postMessage('pong') })
`
  const repo = repoWith({ 'server.cjs': server(5668), 'public/index.html': `${PAGE}<script src="/a.js"></script>`, 'public/a.js': 'window.a = 1\n' }, { 'public/sw.js': caching, 'public/b.js': script('b') })
  const never = `window.a = 1\nfunction deleteEverything() {\n  const all = ['x']\n  all.length = 0\n  document.title = 'deleted'\n  return all\n}\nwindow.deleteEverything = deleteEverything\n`
  const CACHED = `caches.open('v1').then((c) => c.match('/b.js')).then((r) => r.text())`
  /** False when the browser itself lost its cache, which happens when it is ended on a busy computer. */
  const attempt = async (profile: string): Promise<boolean> => {
    let [old, isKept] = ['', false]
    repo.write({ 'public/a.js': 'window.a = 1\n' })
    await open(repo, 5668, start, async ({ page, letters, until, reload }) => {
      await until('taken over', async () => (await page('!!navigator.serviceWorker.controller')) === true)
      await reload()
      await until('followed', () => letters('public/b.js') === 'R.N.R')
      old = String(await page(CACHED))
      assert.match(old, /__ran\d+/)
    }, profile)
    repo.write({ 'public/a.js': never })
    await open(repo, 5668, start, async ({ page, letters, why, until }) => {
      await page(`navigator.serviceWorker.ready.then((r) => new Promise((done) => { navigator.serviceWorker.onmessage = done; r.active.postMessage('hi') })).then(() => 1)`)
      await until('page followed', () => letters('public/a.js').endsWith('R'))
      assert.equal(letters('public/a.js'), '.NNNN.R')
      isKept = await page(CACHED) === old
      if (!isKept) return
      await until('told', () => why('public/b.js') && why('public/sw.js'))
      assert.equal(letters('public/b.js'), 'U.U.U')
      assert.match(why('public/b.js'), /did not prepare/)
      assert.doesNotMatch(letters('public/sw.js'), /N/)
    }, profile)
    return isKept
  }
  try {
    for (let i = 0; i < 3; i++) { const profile = newProfile(); try { if (await attempt(profile)) return } finally { remove(profile) } }
    assert.fail('The browser never kept its cache.')
  } finally { repo.dispose() }
})

test('a script that is still on its way when the command ends is not "never loaded"', { skip }, async () => {
  const slow = `const http = require('http')
http.createServer((q, r) => {
  if (q.url === '/') return r.setHeader('content-type', 'text/html').end("<!doctype html><link rel=icon href=data:,><script>addEventListener('load', () => { for (const n of ['public/slow', 'bundle']) document.head.append(Object.assign(document.createElement('script'), { src: '/' + n + '.js' })); document.title = 'asked' })</script>")
  r.setHeader('content-type', 'text/javascript')
  r.write('window.slow = 1\\n')
  console.log('sent a part')
}).listen(5677)
`
  const repo = repoWith({ 'server.cjs': slow }, { 'public/slow.js': 'window.slow = 1\nwindow.late = 2\n', 'public/inside.js': 'window.inside = 1\n' })
  try {
    await open(repo, 5677, start, async ({ page, letters, why, until, session }) => {
      await until('asked', async () => (await page('document.title')) === 'asked')
      await pause(1000)
      assert.deepEqual([letters('public/slow.js'), letters('public/inside.js')], ['NN', 'N'])
      await session.settle()
      assert.deepEqual([letters('public/slow.js'), letters('public/inside.js')], ['UU', 'U'])
      assert.match(why('public/slow.js'), /still on its way/)
      // Nobody knows what is in a bundle that did not arrive.
      assert.match(why('public/inside.js'), /bundle\.js was still on its way/)
    })
  } finally { repo.dispose() }
})

test('later versions that arrive by eval, as a blob or as text are unsure, never "never"', { skip }, async () => {
  const names = ['hot', 'blob', 'text', 'calm']
  const repo = repoWith({ 'server.cjs': server(5669), 'public/index.html': `<!doctype html>${names.map((n) => `<script src="/${n}.js"></script>`).join('')}` }, Object.fromEntries(names.map((n) => [`public/${n}.js`, script(n)])))
  try {
    await open(repo, 5669, start, async ({ page, letters, why, until }) => {
      await until('first load followed', () => names.every((n) => letters(`public/${n}.js`) === 'R.N.R'))
      const next = (n: string) => script(n).replace(`'${n}'`, `'${n}' + 2`).replace(' = 1', ' = 2')
      repo.write({ 'public/hot.js': next('hot'), 'public/blob.js': next('blob'), 'public/text.js': next('text') })
      await until('edits seen', () => ['hot', 'blob', 'text'].every((n) => letters(`public/${n}.js`)[0] === 'N'))
      const map = Buffer.from(JSON.stringify({ version: 3, sources: [], sections: [{ offset: { line: 0, column: 0 }, map: { version: 3, sources: [`file:///${repo.root.replace(/\\/g, '/')}/public/hot.js`], sourcesContent: [next('hot')], names: [], mappings: 'AAAA' } }] })).toString('base64')
      const hot = `${next('hot')}hotNever()\n//# sourceURL=http://localhost:5669/_chunks/1.js?id=2\n//# sourceMappingURL=data:application/json;base64,${map}`
      await page(`(0, eval)(${JSON.stringify(hot)})`)
      await page(`new Promise((done) => { const s = document.createElement('script'); s.src = URL.createObjectURL(new Blob([${JSON.stringify(`${next('blob')}blobNever()`)}])); s.onload = done; document.head.append(s) }).then(() => 1)`)
      await page(`new Function(${JSON.stringify(`${next('text')}return textNever()`)})()`)
      for (const n of ['hot', 'blob', 'text']) await until(n, () => letters(`public/${n}.js`) === 'U.U.R' || letters(`public/${n}.js`) === 'U.U.U')
      assert.match(why('public/hot.js'), /hot update/)
      assert.equal(letters('public/calm.js'), 'R.N.R')
    })
  } finally { repo.dispose() }
})

test('a bundle without a source map makes files without a record unsure', { skip }, async () => {
  const app = "import { late } from './late'\nconst b: string = 'button'\ndocument.title = b\nwindow.onclick = late\n"
  const repo = repoWith({ '.gitignore': 'public/bundle.js\n', 'server.cjs': server(5670), 'public/index.html': '<!doctype html><script src="/bundle.js"></script>' }, { 'src/app.ts': app, 'src/late.ts': 'export const late = () => {\n  console.info("a")\n}\n' })
  try {
    await build({ entryPoints: [path.join(repo.root, 'src/app.ts')], bundle: true, minify: true, outfile: path.join(repo.root, 'public/bundle.js') })
    await open(repo, 5670, start, async ({ page, letters, why, until }) => {
      await until('ran', async () => (await page('document.title')) === 'button')
      await until('told', () => letters('src/app.ts') === '.UUU')
      assert.match(why('src/app.ts'), /bundle\.js ran without a source map/)
      assert.doesNotMatch(letters('src/late.ts'), /[NRP]/)
    })
  } finally { repo.dispose() }
})

test('a bundle that is itself part of the diff names the files in it', { skip }, async () => {
  const repo = repoWith({ 'server.cjs': server(5671), 'public/index.html': '<!doctype html><script src="/bundle.js"></script>' }, { 'src/app.ts': "const label: string = 'button'\ndocument.title = label + location.pathname\n", 'src/other.ts': 'document.title = "other" + location.host\n' })
  try {
    await build({ entryPoints: [path.join(repo.root, 'src/app.ts')], bundle: true, outfile: path.join(repo.root, 'public/bundle.js'), absWorkingDir: repo.root })
    await open(repo, 5671, start, async ({ page, letters, why, until }) => {
      await until('ran', async () => (await page('document.title')) === 'button/')
      await until('told', () => letters('src/app.ts') === 'UU')
      assert.match(why('src/app.ts'), /part of bundle\.js/)
      assert.equal(letters('src/other.ts'), 'N')
    })
  } finally { repo.dispose() }
})

test('Vite: a package that was built without a source map makes its sources unsure', { skip }, async () => {
  const repo = makeRepo({
    'package.json': '{"type":"module"}', 'vite.config.js': 'export default { cacheDir: ".cache" }\n', '.gitignore': 'node_modules\n.cache\ndist\n',
    'index.html': '<!doctype html><head><link rel="icon" href="data:,"></head><script type="module">import { size } from "/packages/ui/dist/index.js"\ndocument.title = size("a")</script>',
  })
  repo.write({
    'packages/ui/src/index.ts': "export function size(name: string): string {\n  if (name === 'b') return 'big'\n  return 'small'\n}\n",
    'packages/ui/dist/index.js': "export function size(name) {\n    if (name === 'b')\n        return 'big';\n    return 'small';\n}\n",
  })
  try {
    await open(repo, 5675, [process.execPath, path.resolve('node_modules/vite/bin/vite.js'), '--port', '5675', '--strictPort'], async ({ page, letters, why, until }) => {
      await until('ran', async () => (await page('document.title')) === 'small')
      await until('told', () => letters('packages/ui/src/index.ts') === '.UU.')
      assert.match(why('packages/ui/src/index.ts'), /source map/)
    })
  } finally { repo.dispose() }
})

test('Vite: unchanged scripts, styles and images do not cast doubt on files that were never loaded', { skip }, async () => {
  const repo = makeRepo({
    'package.json': '{"type":"module"}', 'vite.config.js': 'export default { cacheDir: ".cache" }\n', '.gitignore': 'node_modules\n.cache\n',
    'index.html': '<!doctype html><head><link rel="icon" href="data:,"></head><script src="/old.js"></script><script type="module">import "/src/main.js"</script>',
    'public/old.js': 'window.old = 1\n', 'src/plain.js': 'export default 1\n', 'src/linked.js': "import './plain.js'\nexport default 2\n", 'src/a.css': 'body { color: red }\n', 'src/a.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n', 'src/a.json': '{"a":1}\n',
  })
  fs.symlinkSync(path.resolve('node_modules'), path.join(repo.root, 'node_modules'), 'junction')
  repo.write({ 'src/main.js': "import plain from './plain.js'\nimport './linked.js'\nimport './a.css'\nimport image from './a.svg'\nimport text from './a.svg?raw'\nimport { a } from './a.json'\nwindow.all = [plain, image, text, a].length\n", 'src/lazy.js': script('lazy') })
  try {
    await open(repo, 5672, [process.execPath, path.resolve('node_modules/vite/bin/vite.js'), '--port', '5672', '--strictPort'], async ({ page, letters, status, until }) => {
      await until('ran', async () => (await page('window.all')) === 4)
      await until('followed', () => letters('src/main.js').endsWith('R'))
      await pause(1500)
      assert.equal(status('src/lazy.js'), 'not-loaded')
      assert.equal(letters('src/lazy.js'), 'N.N.N')
    })
  } finally { repo.dispose() }
})

test('audio worklets are followed', { skip }, async () => {
  const worklet = `class P extends AudioWorkletProcessor {\n  process() {\n    this.port.postMessage('ran')\n    return false\n  }\n  unused() {\n    return 1\n  }\n}\nregisterProcessor('p', P)\n`
  const repo = repoWith({ 'server.cjs': server(5673), 'public/index.html': '<!doctype html><p>x' }, { 'public/worklet.js': worklet })
  try {
    await open(repo, 5673, start, async ({ page, letters, until }) => {
      const answer = await page(`(async () => {
        const c = new OfflineAudioContext(1, 128, 44100)
        await c.audioWorklet.addModule('/worklet.js')
        const n = new AudioWorkletNode(c, 'p')
        const said = new Promise((done) => { n.port.onmessage = (e) => done(e.data) })
        n.connect(c.destination)
        await c.startRendering()
        return said
      })()`)
      assert.equal(answer, 'ran')
      await until('followed', () => letters('public/worklet.js') === '..RR..N..R')
    })
  } finally { repo.dispose() }
})
