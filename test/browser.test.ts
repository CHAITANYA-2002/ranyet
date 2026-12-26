import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findBrowser } from '../src/browser/launch.ts'
import { Session } from '../src/run/session.ts'
import { makeRepo, type Repo } from './harness.ts'

const skip = !findBrowser() && 'no browser installed'
const FIXTURE = path.resolve('test/fixtures/web')
const API = 5611
const WEB = 5612
let repo: Repo
let session: Session
let api: Session
let page: (code: string) => Promise<unknown>
let profile: string

const files = (dir: string, base = dir): Record<string, string> => Object.assign({}, ...fs.readdirSync(dir, { withFileTypes: true }).map((e) =>
  (e.isDirectory() ? files(path.join(dir, e.name), base) : { [path.relative(base, path.join(dir, e.name)).replace(/\\/g, '/')]: fs.readFileSync(path.join(dir, e.name), 'utf8') })))
const until = async (what: string, check: () => unknown | Promise<unknown>) => {
  for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 100)) }
  assert.fail(`Timed out: ${what}`)
}
/** State letter in front of every added line, e.g. "R  setStatus('done')". */
const lines = (s: Session, file: string) => {
  const letters: Record<string, string> = { ran: 'R', partial: 'P', never: 'N', unsure: 'U' }
  return (s.report().files.find((f) => f.path === file)?.hunks ?? []).flatMap((h) => h.rows.filter((r) => r.k === 'add').map((r) => `${r.s ? letters[r.s] : '.'} ${r.t.trim()}`))
}
const stateOf = (s: Session, file: string, code: string) => lines(s, file).find((l) => l.slice(2) === code)?.[0]

before(async () => {
  if (skip) return
  repo = makeRepo({ 'readme.txt': 'x' })
  fs.symlinkSync(path.resolve('node_modules'), path.join(repo.root, 'node_modules'), 'junction')
  const all = files(FIXTURE)
  repo.write({ ...all, 'server/index.ts': all['server/index.ts']!.replaceAll('5598', String(API)), 'vite.config.ts': all['vite.config.ts']!.replaceAll('5598', String(API)) })
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-prof-'))
  const node = process.execPath
  api = await Session.open({ cwd: repo.root, command: [node, 'node_modules/tsx/dist/cli.mjs', 'server/index.ts'] })
  session = await Session.open({ cwd: repo.root, command: [node, 'node_modules/vite/bin/vite.js', '--port', String(WEB), '--strictPort'] })
  let out = ''
  void api.start((c) => { out += c }).catch(() => null)
  void session.start((c) => { out += c }).catch(() => null)
  await until('servers up', () => fetch(`http://localhost:${WEB}/api/refund`).then((r) => r.ok, () => false)).catch((e) => { throw new Error(`${e.message}\n${out}`) })
  const { cdp, tracker } = await session.openBrowser(`http://localhost:${WEB}/`, null, { profile, headless: true })
  const sessionId = await tracker.pageSession(`:${WEB}`)
  page = async (expression) => (await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)).result?.value
  await until('page rendered', () => page('!!document.querySelector("#pay")'))
}, { timeout: 40_000 })
after(async () => {
  if (skip) return
  await Promise.all([session?.close(), api?.close()])
  repo?.dispose()
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

test('page load lights up rendering but not the handlers', { skip }, () => {
  const app = lines(session, 'src/App.tsx')
  assert.equal(app.filter((l) => l[0] === 'U').length, 0, app.join('\n'))
  assert.equal(stateOf(session, 'src/App.tsx', "const items: Item[] = [{ id: 1, name: 'a' }]"), 'R')
  assert.equal(stateOf(session, 'src/App.tsx', "const res = await fetch('/api/pay')"), 'N')
  assert.equal(stateOf(session, 'src/App.tsx', "{status === 'done' && <b>Paid</b>}"), 'P')
  assert.equal(stateOf(session, 'src/App.tsx', 'interface Item {'), '.')
})

test('a click lights up browser and server code within a second', { skip }, async () => {
  await page('document.querySelector("#pay").click()')
  const start = Date.now()
  await until('browser code', () => stateOf(session, 'src/App.tsx', "{status === 'done' && <b>Paid</b>}") === 'R')
  await until('server code', () => stateOf(api, 'server/index.ts', 'res.json(payment)') === 'R')
  assert.ok(Date.now() - start < 2000)
  assert.equal(stateOf(session, 'src/App.tsx', 'return'), 'N')
  assert.equal(stateOf(api, 'server/index.ts', "throw new Error('empty cart')"), 'N')
  assert.equal(stateOf(api, 'server/index.ts', "app.get('/api/refund', (_req: Request, res: Response) => {"), 'R')
})

test('a crash shows where it happened and leaves the rest dark', { skip }, async () => {
  await page('document.querySelector("#broken").click()')
  await until('crash seen', () => stateOf(session, 'src/App.tsx', 'const data = JSON.parse(input) as Item') === 'R')
  assert.equal(stateOf(session, 'src/App.tsx', 'const id: number = data.id'), 'N')
  assert.equal(stateOf(session, 'src/App.tsx', 'return id'), 'N')
})

test('an uncaught error is named the first time', { skip }, async () => {
  const errorOn = (text: string) => session.report().files.flatMap((f) => f.hunks).flatMap((h) => h.rows).find((r) => r.t.includes(text))?.e ?? ''
  await page('document.querySelector("#uncaught").click()')
  await until('uncaught error', () => errorOn('missing.length').includes('TypeError'))
})

test('mark shows only what the next click runs', { skip }, async () => {
  await session.mark()
  const recent = () => session.report().files.flatMap((f) => f.hunks).flatMap((h) => h.rows).filter((r) => r.r).map((r) => r.t.trim())
  assert.deepEqual(recent(), [])
  await page('document.querySelector("#broken").click()')
  await until('marked run', () => recent().includes("parseBad('{nope')"))
  assert.ok(!recent().includes("const res = await fetch('/api/pay')"))
  assert.equal(stateOf(session, 'src/App.tsx', "const res = await fetch('/api/pay')"), 'R')
})

test('editing one line resets only that line, also with hot reload', { skip }, async () => {
  const file = path.join(repo.root, 'src/App.tsx')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace("    setStatus('done')\n  }\n", "    console.info('paid')\n    setStatus('done')\n  }\n"))
  await until('edit noticed', () => stateOf(session, 'src/App.tsx', "console.info('paid')"))
  assert.equal(stateOf(session, 'src/App.tsx', "console.info('paid')"), 'N')
  assert.equal(stateOf(session, 'src/App.tsx', 'if (!res.ok) {'), 'R')
  await new Promise((r) => setTimeout(r, 1000))
  // Vite may reload the whole page here.
  await until('page is back', () => page('!!document.querySelector("#pay")'))
  await page('document.querySelector("#pay").click()')
  await until('new line ran', () => stateOf(session, 'src/App.tsx', "console.info('paid')") === 'R')
})
