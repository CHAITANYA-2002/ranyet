/** The live page: what is left, what just ran, keys, and going on after a restart. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Report, Row } from '../src/engine/report.ts'
import { Session } from '../src/run/session.ts'
import { createNews } from '../src/server/page/news.ts'
import { placesIn, step } from '../src/server/page/places.ts'
import { startPanel } from '../src/server/server.ts'
import { node, skip } from './browser.ts'
import { makeRepo } from './harness.ts'

const S = { R: 'ran', P: 'partial', N: 'never', U: 'unsure' } as const
/** One file per string, one letter per line. */
const report = (files: Record<string, string>, more: Partial<Report> = {}, row: (file: string, n: number) => Partial<Row> = () => ({})): Report => ({
  version: 1, root: '', repo: 'x', command: '', base: 'HEAD', commit: null, moved: false, repository: true, epoch: 1, running: true, time: '', before: 0, runs: 0, unused: 0, counts: { ran: 0, partial: 0, never: 0, unsure: 0 }, ...more,
  files: Object.entries(files).map(([name, letters]) => ({
    path: name, change: 'modified', status: 'tracked', why: null, runtimes: [], counts: { ran: 0, partial: 0, never: 0, unsure: 0 },
    hunks: [{ header: '', rows: [...letters].map((l, i): Row => ({ k: l === ' ' ? 'context' : 'add', o: null, n: i + 1, t: `line ${i + 1}`, ...(l in S ? { s: S[l as keyof typeof S] } : {}), ...row(name, i + 1) })) }],
  })),
})

test('places that are left, and the way through them', () => {
  const r = report({ 'a.js': 'RNN.NRPN', 'b.js': 'RR', 'c.js': 'N NU' })
  const order = ['c.js', 'a.js', 'b.js']
  const places = placesIn(r, order)
  assert.deepEqual(places.map((p) => `${p.file}:${p.line}-${p.end}`), ['c.js:1-1', 'c.js:3-3', 'c.js:4-4', 'a.js:2-5', 'a.js:7-7', 'a.js:8-8'])
  const walk = (from: number, by: 1 | -1) => places.indexOf(step(places, order, places[from]!, by)!)
  assert.deepEqual([walk(0, 1), walk(5, 1), walk(0, -1), walk(3, -1)], [1, 0, 5, 2])
  assert.equal(step(places, order, null, 1), places[0])
  assert.equal(step([], order, null, 1), null)
  // The place that was just looked at got lit: go on from where it was.
  assert.equal(step(placesIn(report({ 'a.js': 'RRR.RRPN', 'c.js': 'N NU' }), order), order, places[3]!, 1)!.line, 7)
})

test('what just ran', () => {
  const read = createNews()
  assert.deepEqual(read(report({ 'a.js': 'RNNN' }), 0).lit, [])
  assert.deepEqual(read(report({ 'a.js': 'RRNN' }), 1000).lit.map((s) => s.line), [2])
  assert.deepEqual(read(report({ 'a.js': 'RRPN' }), 1500).lit.map((s) => s.line), [2, 3], 'the same click')
  assert.deepEqual(read(report({ 'a.js': 'RRPR' }, {}, (_, n) => (n === 4 ? { e: 'Error: x' } : {})), 9000), { lit: [{ file: 'a.js', line: 4 }], error: { file: 'a.js', line: 4, message: 'Error: x' } })
  assert.equal(read(report({ 'a.js': 'RRPR' }), 9100).error, null)
  // After the lights were cleared, lines that ran for the first time come first.
  const marked = (n: number) => (n === 1 ? { r: 2 as const } : n === 3 ? { r: 1 as const } : {})
  assert.deepEqual(read(report({ 'a.js': 'RRRR' }, { epoch: 2 }, (_, n) => marked(n)), 20_000).lit.map((s) => s.line), [3, 1])
})

const SERVER = `const http = require('http')
let total = 0
const add = (n) => {
  if (n > 5) throw new Error('too much')
  total += n
}
const late = () => {
  return total
}
http.createServer((q, r) => {
  if (q.url === '/add') add(1)
  if (q.url === '/late') late()
  if (q.url === '/bad') { try { add(9) } catch { total = -1 } }
  r.setHeader('content-type', 'text/html').end('<!doctype html><title>t</title>')
}).listen(5655)
`

test('the live page in a browser: keys, short view, first and second time, commits, restart', { skip }, async () => {
  const repo = makeRepo()
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-prof-'))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-home-'))
  repo.write({ 'server.cjs': SERVER, 'unused.cjs': 'module.exports = 1\n' })
  const open = () => Session.open({ cwd: repo.root, command: [node, 'server.cjs'], memoryOf: () => path.join(home, 'memory.json') })
  const first = await open()
  let session = first
  let panel = await startPanel(session, 5656, path.join(home, 'key'))
  const address = panel.url
  const until = async (what: string, check: () => unknown) => {
    for (let i = 0; i < 120; i++) { if (await Promise.resolve(check()).catch(() => false)) return; await new Promise((r) => setTimeout(r, 100)) }
    assert.fail(`Timed out: ${what}`)
  }
  const up = () => fetch('http://localhost:5655/').then((r) => r.ok)
  try {
    void session.start(() => null).catch(() => null)
    await until('server', up)
    const { cdp, tracker } = await session.openBrowser(address, null, { profile, headless: true })
    const target = await tracker.pageSession(':5656')
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, target)
    const page = async (expression: string): Promise<unknown> => (await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, target)).result?.value
    const text = (id: string) => page(`document.getElementById('${id}').textContent`)
    const press = async (key: string) => { await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key }, target); await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key }, target) }
    const here = () => page("[...document.querySelectorAll('tr.here')].map((r) => r.closest('section').id.slice(5) + ':' + r.dataset.n).join(' ')")

    await until('first look', async () => /ran only in part$/.test(String(await text('verdict'))))
    assert.equal(await text('verdict'), '4 of 14 changed lines never ran, 3 ran only in part')
    assert.equal(await text('position'), '4 places left')
    await press('n')
    assert.equal(await here(), 'server.cjs:4 server.cjs:5')
    await press('n')
    assert.equal(await here(), 'server.cjs:8')
    assert.equal(await text('position'), '2 of 4 left')
    await press('p')
    assert.equal(await here(), 'server.cjs:4 server.cjs:5')
    assert.equal(await page("[...document.querySelectorAll('tr[data-n=\"11\"] u')].map((u) => u.textContent).join()"), 'add(1)')

    await fetch('http://localhost:5655/add')
    await until('news', async () => /Just ran: server\.cjs:4, 5/.test(String(await text('news'))))
    await press('l')
    await until('short view', async () => (await page("document.querySelectorAll('tr.fold').length > 0 && !document.getElementById('file-server.cjs').querySelector('tr[data-n=\"1\"]')")) === true)
    await press('l')

    await press('c')
    await until('cleared', async () => /^Lights cleared/.test(String(await text('verdict'))))
    await fetch('http://localhost:5655/late')
    await until('first and again', async () => /1 line ran for the first time, \d+ ran again/.test(String(await text('verdict'))))
    assert.equal(await page("document.querySelector('tr.first').dataset.n"), '8')

    // A file halfway through an edit stays where it is.
    repo.write({ 'server.cjs': SERVER.replace('total += n', 'total += (') })
    await until('unreadable', async () => /Waiting for code/.test(String(await page("document.querySelector('.file p').textContent"))))
    assert.equal(await page("document.querySelector('.file h2').textContent"), 'server.cjs')
    repo.write({ 'server.cjs': SERVER })

    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qam', 'x', '--allow-empty'], { cwd: repo.root })
    spawnSync('git', ['add', '-A'], { cwd: repo.root })
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'y'], { cwd: repo.root })
    await until('commit noticed', async () => /You have committed since then/.test(String(await text('about'))))
    await page("[...document.querySelectorAll('#about button')].find((b) => /new commit/.test(b.textContent)).click()")
    await until('new start', async () => (await text('verdict')) === 'No changes yet')
    spawnSync('git', ['reset', '-q', '--mixed', 'HEAD~1'], { cwd: repo.root })
    await page("[...document.querySelectorAll('#about button')].find((b) => /new commit/.test(b.textContent))?.click()")

    // The same port keeps its address, and an open page goes on by itself. What ran before still counts.
    first.save()
    panel.close()
    await until('stopped', async () => /^Stopped\. /.test(String(await text('verdict'))))
    first.stopCommand('SIGKILL')
    await until('server gone', () => up().then(() => false, () => true))
    session = await open()
    panel = await startPanel(session, 5656, path.join(home, 'key'))
    assert.equal(panel.url, address)
    void session.start(() => null).catch(() => null)
    await until('goes on', async () => /ran in an earlier run/.test(String(await text('about'))))
    await page("[...document.querySelectorAll('#about button')].find((b) => /Forget/.test(b.textContent)).click()")
    await until('forgotten', async () => !/earlier run/.test(String(await text('about'))))
  } finally {
    panel.close()
    await first.close()
    await session.close()
    repo.dispose()
    // A busy browser can hold its files a little longer. That says nothing about the page.
    for (const f of [profile, home]) try { fs.rmSync(f, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch { /* the system clears its temp folder */ }
  }
})
