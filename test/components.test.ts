/** Scripts that are only a part of their file: Vue and Svelte components, and HTML pages. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyzeJs } from '../src/analyze/js.ts'
import { scriptBlocks } from '../src/analyze/scripts.ts'
import { isMarkup } from '../src/instrument/names.ts'
import { ranyet } from './cli.ts'
import { node, open, repoWith, skip, vite } from './browser.ts'
import { makeRepo, track, verdicts } from './harness.ts'

const code = (file: string, text: string) => scriptBlocks(file, text).map((b) => `${b.kind}:${text.slice(b.from, b.to).trim()}`)

test('which parts of a file are scripts', () => {
  assert.deepEqual(code('a.html', [
    '<!-- <script>no()</script> -->', '<textarea><script>no()</script></textarea>', '<template><script>no()</script></template>', '<script src="x.js">no()</script>', '<script type="application/json">{}</script>',
    '<script type="importmap">{}</script>', '<script>a("</scr" + "ipt>")</script >', "<SCRIPT TYPE='module' data-x=\"a>b\">b()</SCRIPT>", '<script></script>', '<script type=text/javascript>c()',
  ].join('\n')), ['jsx:a("</scr" + "ipt>")', 'jsx:b()', 'jsx:c()'])
  assert.deepEqual(code('a.vue', '<template><div><template #x><script>no()</script></template></div></template>\n<script lang="ts">a()</script>\n<script setup lang="tsx">b()</script>'), ['ts:a()', 'tsx:b()'])
  assert.deepEqual(code('a.svelte', '<script module>a()</script>\n<script lang="ts">b()</script>\n<p/>'), ['jsx:a()', 'ts:b()'])
})

test('only scripts hold lines that can run, and calls for the compiler do not', () => {
  const letters = (file: string, text: string) => analyzeJs(file, text)?.lines.map((ids) => (ids.length ? 'x' : '.')).join('') ?? null
  assert.equal(letters('a.vue', '<script setup lang="ts">\nconst p = withDefaults(defineProps<{ a?: number }>(), { a: 1 })\nconst n: number = 1\n</script>\n<template>\n  <p @click="n = 2">{{ n }}</p>\n</template>\n'), '..x.....')
  assert.equal(letters('a.svelte', '<script>\nlet { a = 1 } = $props()\nlet b = $state(a)\n</script>\n{b}\n'), '..x...')
  assert.equal(letters('a.vue', '<script setup>\nconst = 1\n</script>'), null)
  // A page that a server fills in is no JavaScript yet, but its other scripts are.
  assert.equal(letters('a.html', '<script>\nlet a = {{ value }}\n</script>\n<script>\nb()\n</script>'), '.x..x.')
})

test('one script of a page says nothing about the script before it', () => {
  const { regions } = analyzeJs('a.html', '<script>\na()\nb()\n</script>\n<script>\nc()\n</script>')!
  assert.deepEqual(regions.map((r) => [r.start.line, r.next ?? null]), [[2, 1], [3, null], [6, null]])
})

test('requests for styles and templates of a component are not its script', () => {
  for (const url of ['/src/App.vue?vue&type=style&index=0&scoped=1&lang.css', '/src/B.svelte?svelte&type=style&lang.css', '/index.html?html-proxy&inline-css&index=0.css', '/a.vue?vue&type=template&id=1&lang.js', '/a.vue?type=style&index=0']) assert.ok(isMarkup(`http://localhost:1${url}`), url)
  for (const url of ['/src/App.vue', '/src/App.vue?t=17', '/src/App.vue?vue&type=script&setup=true&lang.ts', '/index.html?html-proxy&index=0.js', '/src/style.js?x=type']) assert.ok(!isMarkup(`http://localhost:1${url}`), url)
})

test('Vite: Vue and Svelte components, and scripts in the page itself', { skip }, async () => {
  const repo = repoWith({
    'vite.config.js': "import vue from '@vitejs/plugin-vue'\nimport { svelte } from '@sveltejs/vite-plugin-svelte'\nexport default { plugins: [vue(), svelte()], cacheDir: 'node_modules/.vite/ranyet-components' }\n",
    'index.html': `<!doctype html>
<link rel="icon" href="data:,">
<div id="app"></div><div id="box"></div>
<script>
  window.classic = 1
  function unused() {
    return 1
  }
</script>
<script type="module" src="/src/main.js"></script>
<script type="module">
  const inline = 2
  if (inline > 3) {
    alert('never')
  }
</script>
`,
    'src/main.js': "import { createApp } from 'vue'\nimport { mount } from 'svelte'\nimport App from './App.vue'\nimport Box from './Box.svelte'\ncreateApp(App, { start: 2 }).mount('#app')\nmount(Box, { target: document.getElementById('box'), props: { title: 'x' } })\n",
    'src/App.vue': `<script lang="ts">
export const shared = 1
</script>
<script setup lang="ts">
import { ref } from 'vue'
const props = defineProps<{ start: number }>()
const n = ref<number>(props.start)
function add(by: number): void {
  if (by < 0) {
    throw new Error('negative')
  }
  n.value += by
}
const clear = () => {
  n.value = 0
}
</script>
<template>
  <button id="add" @click="add(1)">{{ n }}</button><button id="clear" @click="clear">x</button><button id="bad" @click="add(-1)">x</button>
</template>
<style scoped>
button { color: red }
</style>
`,
    'src/Box.svelte': `<script lang="ts">
  let { title }: { title: string } = $props()
  let count = $state(0)
  function up() {
    count += 1
    if (count > 5) {
      count = 0
    }
  }
</script>
<button id="up" onclick={up}>{title} {count}</button>
<style>button { color: red }</style>
`,
  })
  try {
    await open(repo, 5651, vite(5651), {}, async ({ page, letters, until, session }) => {
      await until('mounted', async () => (await page("document.querySelector('#up')?.textContent")) === 'x 0')
      await until('followed', () => letters('src/Box.svelte')[2] === 'R' && letters('index.html')[11] === 'R')
      assert.equal(letters('src/App.vue'), '.R....R.NN.N.RN'.padEnd(23, '.'))
      assert.equal(letters('src/Box.svelte'), '..R.NNN.....')
      assert.equal(letters('index.html'), '....R.N....RRN..')
      await page("for (const id of ['add', 'up', 'clear', 'bad']) document.getElementById(id).click()")
      await until('clicked', () => letters('src/App.vue')[9] === 'R')
      assert.equal(letters('src/App.vue'), '.R....R.RR.R.RR'.padEnd(23, '.'))
      assert.equal(letters('src/Box.svelte'), '..R.RRN.....')
      const app = () => session.report().files.find((f) => f.path === 'src/App.vue')!.hunks[0]!.rows
      await until('the error has its line', () => app()[9]!.e === 'Error: negative')
    })
  } finally { repo.dispose() }
})

const MENU = "\n  const menu = document.title.length\n  function toggle() {\n    return menu + 1\n  }\n"
const SERVER = `
const http = require('http'), fs = require('fs')
const types = { html: 'text/html; charset=utf-8', js: 'text/javascript' }
http.createServer((req, res) => {
  const name = req.url === '/' ? 'index.html' : req.url.slice(1)
  if (!fs.existsSync(name)) { res.writeHead(404).end(); return }
  const headers = { 'content-type': types[name.split('.')[1]] }
  if (name === 'exact.html') headers['content-security-policy'] = "script-src 'sha256-" + require('crypto').createHash('sha256').update(/<script>([^]*)<\\/script>/.exec(fs.readFileSync(name, 'utf8'))[1]).digest('base64') + "'"
  res.writeHead(200, headers).end(fs.readFileSync(name, 'utf8').replace('{{ name }}', 'Asha').replace('</body>', '<script>window.reloader = 1</script></body>'))
}).listen(5652)
`

test('plain pages: each script on its own, equal scripts in several pages, pages that the server fills in', { skip }, async () => {
  const start = (body: string) => `<!doctype html>\n<html><head><title>t</title><link rel="icon" href="data:,"></head>\n<body>\n${body}\n</body></html>\n`
  const repo = makeRepo({ 'old.html': start(`<script>${MENU}</script>`), 'server.cjs': SERVER })
  try {
    repo.write({
      'index.html': start(`<script>${MENU}</script>\n<script>throw new Error('broken here')\nwindow.after = 1\n</script>\n<button onclick="toggle()">x</button>\n<script>\r\n  window.last = 'ü'\r\n</script>\n<script src="app.js"></script>`),
      'about.html': start(`<script>${MENU}</script>`), 'app.js': 'window.app = 1\n',
      'filled.html': start("<script>\n  const person = '{{ name }}'\n  document.title = person + ' is here'\n  document.body.dataset.person = person\n</script>"),
      'exact.html': start('<script>\n  window.exact = 1\n</script>'),
    })
    await open(repo, 5652, [node, 'server.cjs'], {}, async ({ page, letters, until, status, session }) => {
      const why = (file: string) => session.report().files.find((f) => f.path === file)?.why
      await until('ran', async () => (await page('window.last')) === 'ü')
      await until('followed', () => letters('app.js') === 'R')
      const index = () => letters('index.html')
      assert.equal(index(), '....R.N..RN...R...')
      assert.equal(session.report().files.find((f) => f.path === 'index.html')!.hunks[0]!.rows[9]!.e, 'Error: broken here')
      assert.deepEqual([status('about.html'), letters('about.html')], ['not-loaded', '....N.N...'])
      await page("document.querySelector('button').click()")
      await until('clicked', () => index()[6] === 'R')
      await page("location.href = '/about.html'")
      await until('second page', () => letters('about.html')[4] === 'R')
      await page("location.href = '/filled.html'")
      await until('filled page', () => status('filled.html') === 'unclear')
      assert.equal(letters('filled.html'), '....UUU..')
      assert.match(why('filled.html')!, /server changed this script/)
      await page("location.href = '/exact.html'")
      await until('exact page', () => status('exact.html') === 'unclear')
      assert.equal(await page('window.exact'), 1)
      assert.match(why('exact.html')!, /exact bytes/)
    })
  } finally { repo.dispose() }
})

const TEMPLATES = `
const http = require('http'), fs = require('fs'), crypto = require('crypto')
const log = []
const read = (f) => fs.readFileSync(f, 'utf8')
const page = (r, text, headers = {}, status = 200) => { const body = Buffer.from(text); r.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'content-length': body.length, ...headers }).end(body) }
const hash = (text) => "'sha256-" + crypto.createHash('sha256').update(/<script>([^]*?)<\\/script>/.exec(text)[1]).digest('base64') + "'"
http.createServer((q, r) => {
  const url = new URL(q.url, 'http://x')
  if (url.pathname === '/log') { log.push(url.searchParams.get('m')); return r.end() }
  if (url.pathname === '/all') return r.setHeader('content-type', 'application/json').end(JSON.stringify(log))
  if (url.pathname === '/') return page(r, '<!doctype html><title>start</title>')
  if (url.pathname === '/values') return page(r, read('t/values.html').replace('{{ data }}', '[1,2,3]'))
  if (url.pathname === '/missing') return page(r, read('t/missing.html'), {}, 404)
  if (url.pathname === '/loop') return page(r, read('t/loop.html').replace(/{% for %}([^]*){% endfor %}/, '$1$1'))
  if (url.pathname === '/either') return page(r, read('t/either.html').replace(/{% if %}[^]*{% else %}([^]*){% endif %}/, '$1'))
  if (url.pathname === '/srcdoc') return page(r, read('t/srcdoc.html'))
  if (url.pathname === '/rules') return page(r, read('t/rules.html'), { 'content-security-policy': ["frame-ancestors 'none'", 'script-src ' + hash(read('t/rules.html'))] })
  if (url.pathname === '/save') return page(r, read('t/save.html'))
  if (url.pathname === '/file') return page(r, read('t/save.html'), { 'content-disposition': 'attachment; filename=save.html' })
  if (url.pathname === '/part') return r.setHeader('content-type', 'text/plain').end(read('t/whole.html').split('<!-- part -->')[1])
  if (url.pathname === '/stream') { r.setHeader('content-type', 'text/html').write('<!doctype html><p>first</p>'); return setInterval(() => r.write('<p>more</p>'), 300) }
  r.writeHead(404).end()
}).listen(5657)
`

test('pages that servers fill in, repeat, refuse, stream or hand out as files', { skip }, async () => {
  const repo = makeRepo({ 'server.cjs': TEMPLATES })
  const top = '<!doctype html>\n<meta charset="utf-8"><title>t</title>\n'
  try {
    repo.write({
      't/values.html': `${top}<script>\n  fetch('/log?m=' + {{ data }}.length)\n</script>\n`,
      't/missing.html': `${top}<script>\n  fetch('/log?m=missing')\n</script>\n`,
      't/loop.html': `${top}{% for %}<p class="item">x</p>\n<script>\n  if (document.querySelectorAll('.item').length === 2) {\n    fetch('/log?m=second')\n  }\n</script>{% endfor %}\n`,
      't/either.html': `${top}{% if %}<script>\n  fetch('/log?m=either')\n</script>{% else %}<script>\n  fetch('/log?m=either')\n</script>{% endif %}\n`,
      't/srcdoc.html': `${top}<iframe id="f" srcdoc="<h2>Hi</h2><script>parent.shown = 1</script><p>end</p>"></iframe>\n<script>\n  setTimeout(() => fetch('/log?m=shown-' + window.shown + f.contentDocument.body.textContent), 700)\n</script>\n`,
      't/rules.html': `${top}<script>\n  document.title = 'allowed'\n</script>\n`,
      't/save.html': `${top}<script id="app">\n  window.own = document.getElementById('app').outerHTML + document.scripts[0].textContent\n</script>\n`,
      't/whole.html': `${top}<h1>whole page</h1>\n<script>\n  const long = 'a script that is much longer than the one below'\n  document.title = long\n</script>\n<!-- part -->\n<script>\n  fetch('/log?m=part')\n</script>\n<!-- part -->\n`,
      't/unused.html': `${top}<script>\n  fetch('/log?m=never opened at all')\n</script>\n`,
    })
    await open(repo, 5657, [node, 'server.cjs'], {}, async ({ page, letters, until, session }) => {
      const why = (file: string) => session.report().files.find((f) => f.path === file)?.why ?? ''
      const logged = async (what: string) => (await (await fetch('http://localhost:5657/all')).text()).includes(what)
      const go = async (route: string, what: string) => { await page(`location.href = '${route}'`); await until(what, () => logged(what)) }
      await until('open', async () => (await page('document.title')) === 'start')
      await go('/values', '3')
      await until('values', () => letters('t/values.html')[3] === 'U')
      assert.match(why('t/values.html'), /server changed this script/)
      await go('/missing', 'missing')
      await until('an answer with an error', () => letters('t/missing.html')[3] === 'R')
      await go('/loop', 'second')
      await until('the second copy', () => letters('t/loop.html').slice(4, 6) === 'RR')
      await go('/either', 'either')
      await until('either', () => /several places/.test(why('t/either.html')))
      await go('/srcdoc', 'shown-1Hiparent.shown = 1end')
      await page("location.href = '/rules'")
      await until('rules', async () => (await page('document.title')) === 'allowed')
      await until('rules noticed', () => /exact bytes/.test(why('t/rules.html')))
      await page("location.href = '/save'")
      await until('saved', async () => typeof (await page('window.own')) === 'string')
      assert.equal(await page('window.own'), "<script id=\"app\">\n  window.own = document.getElementById('app').outerHTML + document.scripts[0].textContent\n</script>\n  window.own = document.getElementById('app').outerHTML + document.scripts[0].textContent\n")
      await until('save followed', () => letters('t/save.html')[3] === 'R')
      await page("fetch('/part').then((r) => r.text()).then((t) => { const d = new DOMParser().parseFromString(t, 'text/html'); const s = document.createElement('script'); s.textContent = d.querySelector('script').textContent; document.head.append(s) })")
      await until('part', () => logged('part'))
      await until('part noticed', () => letters('t/whole.html').includes('U'))
      // A page that never ends must appear bit by bit.
      await page("location.href = '/'")
      await until('start', async () => (await page('document.title')) === 'start')
      await page("(() => { const f = document.createElement('iframe'); f.src = '/stream'; f.id = 'f'; document.body.append(f) })()")
      await until('stream', async () => String(await page("document.getElementById('f').contentDocument.body?.textContent")).startsWith('firstmore'))
      assert.equal(session.report().files.find((f) => f.path === 't/unused.html')!.status, 'not-loaded')
    })
  } finally { repo.dispose() }
})

test('a page that is saved for the first time while the app is open', { skip }, async () => {
  const repo = makeRepo({ 'index.html': '<!doctype html><title>t</title>\n<script>\nwindow.a = 1\n</script>\n', 'server.cjs': SERVER.replace('5652', '5653') })
  try {
    repo.write({ 'x.js': 'window.x = 1\n' })
    await open(repo, 5653, [node, 'server.cjs'], {}, async ({ page, letters, until }) => {
      await until('ran', async () => (await page('window.a')) === 1)
      repo.write({ 'index.html': '<!doctype html><title>t</title>\n<script>\nwindow.a = 2\nwindow.b = () => 1\n</script>\n' })
      await until('noticed', () => letters('index.html').length === 2)
      await page('location.reload()')
      await until('followed', () => letters('index.html') === 'RP')
    })
  } finally { repo.dispose() }
})

test('a test that runs the script of a page without a browser', async () => {
  const repo = makeRepo({})
  try {
    repo.write({ 'index.html': '<script>\nglobalThis.a = 1\n</script>\n', 'plain.html': '<p>no script</p>\n', 'a.cjs': "const vm = require('vm')\nconst text = require('fs').readFileSync('index.html', 'utf8')\nnew vm.Script(/<script>([^]*)<\\/script>/.exec(text)[1], { filename: 'about:blank' }).runInThisContext()\nconsole.log(a)\n" })
    const { store, run } = await track(repo, node, ['a.cjs'])
    assert.equal(run.stdout, '1\n')
    assert.equal(verdicts(store, 'index.html'), '.U.')
    assert.equal(store.view().find((f) => f.path === 'plain.html')!.status, 'unsupported')
    assert.equal(verdicts(store, 'a.cjs'), 'RRRR')
  } finally { repo.dispose() }
})

test('Vitest runs Vue components', () => {
  const repo = repoWith({
    'vitest.config.js': "import vue from '@vitejs/plugin-vue'\nexport default { plugins: [vue()] }\n",
    'a.vue': "<script setup>\nimport { ref } from 'vue'\nconst n = ref(1)\nfunction add() {\n  n.value += 1\n}\nfunction never() {\n  n.value = 0\n}\ndefineExpose({ add, never, n })\n</script>\n<template><p>{{ n }}</p></template>\n",
    'a.test.js': "import { expect, test } from 'vitest'\nimport { createSSRApp, h } from 'vue'\nimport { renderToString } from 'vue/server-renderer'\nimport A from './a.vue'\ntest('renders', async () => {\n  expect(await renderToString(createSSRApp({ render: () => h(A) }))).toContain('1')\n})\n",
  })
  try {
    const { letters, run } = ranyet(repo.root, [node, 'node_modules/vitest/vitest.mjs', 'run'])
    assert.equal(run.status, 0, run.stdout + run.stderr)
    assert.equal(letters('a.vue'), '..R.N..N....')
  } finally { repo.dispose() }
})

