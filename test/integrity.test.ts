/** Scripts that a page only accepts byte for byte, when the news about them come in an unlucky order. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Cdp } from '../src/browser/cdp.ts'
import { IntegrityWatch } from '../src/browser/integrity.ts'

const PAGE = '<!doctype html><script src="/tag.js" integrity="sha256-x"></script>'

/** A browser that says what the test tells it to say. */
function browser(answer: () => Promise<object>) {
  const listeners = new Map<string, ((p: any, session?: string) => void)[]>()
  const cdp = {
    on: (name: string, listener: (p: any, session?: string) => void) => { listeners.set(name, [...(listeners.get(name) ?? []), listener]) },
    send: (name: string) => (name === 'Network.streamResourceContent' ? answer() : Promise.resolve({})),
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

test('a browser that does not hand out the text of a page holds no script up', async () => {
  const { watch } = browser(() => Promise.reject(new Error('unknown method')))
  const begin = Date.now()
  assert.equal(await watch.covers('http://x/tag.js', 'f'), false)
  assert.ok(Date.now() - begin < 500)
})
