/** Scripts that a page only accepts byte for byte, when the news about them come in an unlucky order. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Cdp } from '../src/browser/cdp.ts'
import { IntegrityWatch } from '../src/browser/integrity.ts'
import { node, open, repoWith, skip } from './browser.ts'

const PAGE = '<!doctype html><script src="/tag.js" integrity="sha256-x"></script>'

/** A browser that says what the test tells it to say. */
function browser(answer: (method: string) => Promise<object>) {
  const listeners = new Map<string, ((p: any, session?: string) => void)[]>()
  const cdp = {
    on: (name: string, listener: (p: any, session?: string) => void) => { listeners.set(name, [...(listeners.get(name) ?? []), listener]) },
    send: (name: string) => (name.startsWith('Network.') ? answer(name) : Promise.resolve({})),
  } as unknown as Cdp
  const say = (name: string, p: object) => { for (const l of listeners.get(name) ?? []) l(p, 's') }
  const watch = new IntegrityWatch(cdp, () => [], () => {})
  say('Network.responseReceived', { type: 'Document', frameId: 'f', requestId: 'r', response: { url: 'http://x/' } })
  return { watch, say }
}

test('a script that overtakes the text of its page waits for it', async () => {
  const { watch, say } = browser(() => Promise.resolve({ bufferedData: '' }))
  const asked = watch.covers('http://x/tag.js', 'f')
  setTimeout(() => say('Network.dataReceived', { requestId: 'r', data: Buffer.from(PAGE).toString('base64') }), 150)
  assert.equal(await asked, true)
  assert.equal(await watch.covers('http://x/other.js', 'f'), false)
})

test('a page that has already arrived completely is read as a whole', async () => {
  const { watch } = browser((method) => (method === 'Network.getResponseBody' ? Promise.resolve({ body: PAGE, base64Encoded: false }) : Promise.reject(new Error('Request with the provided ID has already finished loading'))))
  assert.equal(await watch.covers('http://x/tag.js', 'f'), true)
})

test('a browser that does not hand out the text of a page holds no script up', async () => {
  const { watch } = browser(() => Promise.reject(new Error('unknown method')))
  const begin = Date.now()
  assert.equal(await watch.covers('http://x/tag.js', 'f'), false)
  assert.ok(Date.now() - begin < 500)
})

/** What the pages say arrives late during the first seconds, in the same order, as on a computer with too much to do. */
function slowPages(delay: number): () => void {
  const proto = Cdp.prototype as unknown as { receive: (m: { sessionId?: string }) => void }
  const { receive } = proto
  let [begin, last] = [0, 0]
  proto.receive = function (m) {
    if (!m.sessionId) { receive.call(this, m); return }
    const now = Date.now()
    begin ||= now
    last = Math.max(last, now - begin < 4000 ? now + delay : now)
    setTimeout(() => receive.call(this, m), last - now)
  }
  return () => { proto.receive = receive }
}

test('on a slow computer, the page still gets the scripts whose bytes it checks', { skip }, async () => {
  const tag = 'window.tag = 1\n'
  const html = `<!doctype html><script src="/plain.js"></script><script src="/tag.js" integrity="sha256-${createHash('sha256').update(tag).digest('base64')}"></script>`
  const repo = repoWith({
    'server.cjs': `require('http').createServer((q, r) => {
  const isPage = q.url === '/'
  r.setHeader('content-type', isPage ? 'text/html' : 'text/javascript').end(isPage ? ${JSON.stringify(html)} : require('fs').readFileSync('public' + q.url))
}).listen(5682)\n`,
    'public/tag.js': tag, 'public/plain.js': 'window.plain = 1\n',
  })
  const restore = slowPages(900)
  try {
    await open(repo, 5682, [node, 'server.cjs'], {}, async ({ page, letters, until }) => {
      await until('both ran', async () => (await page('window.plain + window.tag')) === 2)
      await until('followed', () => letters('public/plain.js') === 'R')
      assert.equal(letters('public/tag.js'), 'U')
    })
  } finally { restore(); repo.dispose() }
})
