/** The browser tracker against a made-up browser, for moments that a real one does not repeat on demand. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Cdp } from '../src/browser/cdp.ts'
import { guardedUrls } from '../src/browser/integrity.ts'
import { BrowserTracker } from '../src/browser/tracker.ts'
import type { Message } from '../src/run/channel.ts'
import { hashText } from '../src/text.ts'
import type { Control } from '../src/types.ts'

const PAGE = 'http://localhost:5674/app/index.html'
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const CODE = 'window.one = 1\nfunction never() {\n  return 2\n}\n'

test('finds the addresses that a page guards with a hash', () => {
  const at = (html: string) => guardedUrls(html, PAGE)
  assert.deepEqual(at('<script src="/a.js"></script><p>integrity</p>'), [])
  assert.deepEqual(at('<script integrity="sha384-x" src="/a.js"></script>'), ['http://localhost:5674/a.js'])
  assert.deepEqual(at("<SCRIPT defer SRC='b.js?x=1&amp;y=2' crossorigin INTEGRITY='sha384-x'></SCRIPT>"), ['http://localhost:5674/app/b.js?x=1&y=2'])
  assert.deepEqual(at('<script src=c.js integrity=sha384-x></script><script data-src="/no.js" integrity="sha384-x">1</script>'), ['http://localhost:5674/app/c.js'])
  assert.deepEqual(at('<script data-x="a > b" src="/d.js"\n integrity="sha384-x"></script>'), ['http://localhost:5674/d.js'])
  assert.deepEqual(at('<base href="/sub/"><link rel="modulepreload" href="e.js" integrity="sha384-x">'), ['http://localhost:5674/sub/e.js'])
  assert.deepEqual(at('<script type="importmap">{"imports":{"f":"/f.js"},"integrity":{"/f.js":"sha384-x","./g.js":"sha384-x"}}</script>'), ['http://localhost:5674/f.js', 'http://localhost:5674/app/g.js'])
  // Without a value nothing is checked, and a broken import map is ignored.
  assert.deepEqual(at('<script src="/h.js" integrity=""></script><script type="importmap">{"integrity":</script>'), [])
})

interface Made {
  readonly messages: Message[]; readonly tracker: BrowserTracker; control: Control
  /** Text of the scripts that the made-up browser read, by id. */
  readonly sources: Map<string, string>
  say(event: string, params: object, session?: string): void
  /** Lets the browser ask for a script and returns what the page got, or null when it was left alone. */
  request(url: string, code: string): Promise<string | null>
  dispose(): void
}

function make(files: Record<string, string>, refresh: (made: Made) => void = () => { /* nothing new */ }): Made {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ld-fake-')))
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text)
  const listeners = new Map<string, ((p: any, s?: string) => void)[]>()
  const bodies = new Map<string, string>()
  const waiting = new Map<string, (code: string | null) => void>()
  const cdp = {
    on: (event: string, l: (p: any) => void) => { listeners.set(event, [...(listeners.get(event) ?? []), l]) },
    send: async (method: string, p: any) => {
      if (method === 'Fetch.getResponseBody') return { body: Buffer.from(bodies.get(p.requestId)!).toString('base64'), base64Encoded: true }
      if (method === 'Fetch.continueRequest') waiting.get(p.requestId)?.(null)
      if (method === 'Fetch.fulfillRequest') waiting.get(p.requestId)?.(Buffer.from(p.body, 'base64').toString('utf8'))
      if (method === 'Debugger.getScriptSource') return { scriptSource: made.sources.get(p.scriptId) }
      return {}
    },
  } as unknown as Cdp
  const say = (event: string, params: object, session = 's') => { for (const l of listeners.get(event) ?? []) l(params, session) }
  let count = 0
  const messages: Message[] = []
  const tracker = new BrowserTracker(cdp, { control: () => made.control, refresh: async () => refresh(made), emit: (m) => { messages.push(m) } }, { ignoredOrigin: 'none:', trustLocal: false })
  const made: Made = {
    messages, tracker, sources: new Map(), say, control: { epoch: 1, root, cwd: '', files: {} },
    request: (url, code) => new Promise((resolve) => {
      const requestId = `r${++count}`
      bodies.set(requestId, code)
      waiting.set(requestId, resolve)
      say('Fetch.requestPaused', { requestId, resourceType: 'Script', responseStatusCode: 200, request: { url }, responseHeaders: [{ name: 'content-type', value: 'text/javascript' }] })
    }),
    dispose: () => fs.rmSync(root, { recursive: true, force: true }),
  }
  return made
}
const listed = (made: Made, name: string, text: string): Control => ({ ...made.control, files: { [name]: { hash: hashText(text), ranges: [[1, 99]], long: [], twins: [] } } })
const doubts = (made: Made) => made.messages.flatMap((m) => (m.t === 'unclear' ? [m] : []))

test('marker ids differ between runs, and hits of other runs are dropped', async () => {
  const runs = [make({ 'a.js': CODE }), make({ 'a.js': CODE })]
  try {
    const ids: number[] = []
    for (const run of runs) {
      run.control = listed(run, 'a.js', CODE)
      const code = await run.request('http://localhost:5674/a.js', CODE)
      ids.push(Number(/__ran(\d+)/.exec(code ?? '')?.[1]))
    }
    assert.notEqual(ids[0], ids[1])
    const [run] = runs as [Made, Made]
    for (const id of [1, ids[1], ids[0]]) run.say('Runtime.bindingCalled', { name: '__ranyetSend', payload: `${id}:0` })
    assert.deepEqual(run.messages.flatMap((m) => (m.t === 'hit' ? [m.script] : [])), [`web-${ids[0]}`])
  } finally { runs.forEach((r) => r.dispose()) }
})

test('each script is looked at on its own, also when the file was followed before', async () => {
  const run = make({ 'a.js': CODE })
  try {
    const url = 'http://localhost:5674/a.js'
    run.control = listed(run, 'a.js', CODE)
    const planted = (await run.request(url, CODE))!
    const read = async (id: string, source: string, name = url) => {
      run.sources.set(id, source)
      run.say('Debugger.scriptParsed', { scriptId: id, url: name, length: source.length, embedderName: name, executionContextId: 1 })
      await pause(20)
    }
    await read('1', planted)
    assert.deepEqual(doubts(run), [])
    // The same text without markers, for example from a cache.
    await read('2', CODE)
    assert.deepEqual(doubts(run).map((d) => [d.file, d.hash]), [['a.js', hashText(CODE)]])
    // A function that was sent elsewhere as text has lost its reporter.
    await read('3', `(${/function never[^]*?\n\}/.exec(planted)![0]})()`, '')
    assert.equal(doubts(run).length, 1, 'told only once per reason and version')
    // Markers that this run never handed out.
    await read('4', 'typeof __ran7=="function"&&__ran7(0);window.one = 1', 'http://localhost:5674/a.js?old')
    assert.match(doubts(run).at(-1)!.why, /did not prepare/)
  } finally { run.dispose() }
})

test('code that needs no markers is not doubted', async () => {
  const code = '// only a comment changed\nwindow.one = 1\n'
  const run = make({ 'a.js': code })
  try {
    run.control = { ...run.control, files: { 'a.js': { hash: hashText(code), ranges: [[1, 1]], long: [], twins: [] } } }
    assert.equal(await run.request('http://localhost:5674/a.js', code), null)
    run.sources.set('1', code)
    run.say('Debugger.scriptParsed', { scriptId: '1', url: 'http://localhost:5674/a.js', length: code.length, embedderName: 'http://localhost:5674/a.js', executionContextId: 1 })
    await pause(20)
    assert.deepEqual(doubts(run), [])
  } finally { run.dispose() }
})

test('a file saved for the first time while its script was loading is unsure', async () => {
  let reads = 0
  // The first reading of the diff had begun before the file was saved.
  const run = make({ 'a.js': CODE }, (made) => { if (++reads > 1) made.control = listed(made, 'a.js', CODE) })
  try {
    assert.equal(await run.request('http://localhost:5674/a.js', CODE), null)
    await pause(1500)
    assert.deepEqual(doubts(run).map((d) => [d.file, d.hash]), [['a.js', hashText(CODE)]])
  } finally { run.dispose() }
})
