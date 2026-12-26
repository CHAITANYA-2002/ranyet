/** Everything around the start: reading git and many files at once, recognising test runs, finding the page, starting the browser. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createAnalyzer } from '../src/analyze/index.ts'
import { findBrowser, launchBrowser } from '../src/browser/launch.ts'
import { filesAt, resolveBase } from '../src/git/repo.ts'
import { DiffReader } from '../src/git/watch.ts'
import { PageFinder, testRun } from '../src/run/page.ts'
import { Session } from '../src/run/session.ts'
import { python } from './cli.ts'
import { makeRepo, type Repo } from './harness.ts'

const git = (repo: Repo, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
const many = (count: number, text: (i: number) => string, end: string) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`m${i}.${end}`, text(i)]))
const temp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), name))
const remove = (folder: string) => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
/** Takes the stored text of a committed file away, as a damaged or crowded system would. Returns how to bring it back. */
function lose(repo: Repo, file: string): () => void {
  const id = git(repo, 'rev-parse', `HEAD:${file}`).trim()
  const stored = path.join(repo.root, '.git/objects', id.slice(0, 2), id.slice(2))
  fs.renameSync(stored, `${stored}.away`)
  return () => fs.renameSync(`${stored}.away`, stored)
}

test('a large diff is read with a handful of git processes', async () => {
  const repo = makeRepo(many(60, (i) => `let a = ${i}\nlet b = 1\n`, 'js'))
  const trace = temp('ld-trace-')
  try {
    repo.write(many(60, (i) => `let a = ${i}\nlet b = 2\n`, 'js'))
    process.env.GIT_TRACE2_EVENT = trace
    const session = await Session.open({ cwd: repo.root, command: ['node'] })
    delete process.env.GIT_TRACE2_EVENT
    const runs = fs.readdirSync(trace).length
    assert.ok(runs > 0 && runs < 12, `${runs} git processes`)
    const { files } = session.report()
    assert.equal(files.length, 60)
    for (const f of files) assert.deepEqual(f.hunks.flatMap((h) => h.rows.filter((r) => r.k === 'add').map((r) => r.t)), ['let b = 2'])
    await session.close()
  } finally { delete process.env.GIT_TRACE2_EVENT; repo.dispose(); remove(trace) }
})

test('many Python files are analysed in one go, and a broken one does not spoil the others', { skip: !python && 'no Python' }, () => {
  const analyzer = createAnalyzer()
  const sources = Array.from({ length: 60 }, (_, i) => ({ file: `m${i}.py`, text: i === 7 ? 'def (:\n' : `def f(a):\n    return a + ${i}\n`, language: 'python' as const }))
  analyzer.prepare([...sources, { file: 'x.js', text: 'let a\n', language: 'js' }, { file: 'x.css', text: '', language: null }])
  const began = Date.now()
  const made = sources.map((s) => analyzer.analyze(s.file, s.text, s.language))
  assert.ok(Date.now() - began < 500, 'every file was analysed again')
  assert.deepEqual(made.flatMap((m, i) => (m ? [] : [i])), [7])
  assert.deepEqual(made[3], createAnalyzer().analyze('m3.py', sources[3]!.text, 'python'))
})

test('earlier texts: odd names, empty files, files without a last line break, and files that did not exist', async () => {
  const files = { 'a b.js': 'let é = "ü"\nlast', 'ä/ö.js': '1\n', 'empty.js': '', 'missing.js': 'x missing\n' }
  const repo = makeRepo(files)
  try {
    const base = (await resolveBase(repo.root, undefined))!
    const texts = await filesAt(repo.root, base, ['nowhere.js', ...Object.keys(files), 'neither/x.js'])
    assert.deepEqual(Object.fromEntries(texts), { 'nowhere.js': '', ...files, 'neither/x.js': '' })
    assert.equal((await filesAt(repo.root, base, [])).size, 0)
  } finally { repo.dispose() }
})

test('a git error is not taken for an empty file, and the next look tries again', async () => {
  const repo = makeRepo({ 'a.js': 'let a = 1\nlet b = 1\n', 'c.js': 'let c = 1\n' })
  try {
    repo.write({ 'a.js': 'let a = 1\nlet b = 2\n' })
    const reader = new DiffReader(repo.root, await resolveBase(repo.root, undefined))
    const restore = lose(repo, 'a.js')
    await assert.rejects((reader as unknown as { readBases(files: string[]): Promise<void> }).readBases(['a.js', 'c.js']), /earlier version of a\.js/)
    restore()
    assert.deepEqual((await reader.read()).map((f) => [f.path, f.baseText]), [['a.js', 'let a = 1\nlet b = 1\n']])
  } finally { repo.dispose() }
})

test('a git that cannot be started is not taken for a repository without commits', async () => {
  const repo = makeRepo({ 'a.js': '1\n' })
  const before = process.env.PATH
  try {
    process.env.PATH = repo.root
    await assert.rejects(resolveBase(repo.root, undefined), /git could not/)
    process.env.PATH = before
    assert.match((await resolveBase(repo.root, undefined))!, /^[0-9a-f]{40}/)
    fs.rmSync(path.join(repo.root, '.git'), { recursive: true, force: true })
    git(repo, 'init', '-q')
    assert.equal(await resolveBase(repo.root, undefined), null)
  } finally { process.env.PATH = before; repo.dispose() }
})

test('an unfinished merge with a file that both sides added can be read', async () => {
  const repo = makeRepo({ 'a.js': '1\n' })
  try {
    const main = git(repo, 'branch', '--show-current').trim()
    git(repo, 'checkout', '-qb', 'side')
    repo.write({ 'new.js': 'let side = 1\n' })
    repo.commit()
    git(repo, 'checkout', '-q', main)
    repo.write({ 'other.js': '1\n', 'new.js': 'let main = 1\n' })
    repo.commit()
    try { git(repo, 'merge', 'side') } catch { /* the conflict is the point */ }
    repo.write({ 'new.js': 'let both = 1\n' })
    const files = await new DiffReader(repo.root, (await resolveBase(repo.root, undefined))!).read()
    assert.ok(files.some((f) => f.path === 'new.js' && f.text === 'let both = 1\n' && f.baseText === 'let main = 1\n'), JSON.stringify(files))
    const older = await new DiffReader(repo.root, (await resolveBase(repo.root, 'HEAD~1'))!).read()
    assert.ok(older.some((f) => f.path === 'new.js' && f.baseText === ''), JSON.stringify(older))
  } finally { repo.dispose() }
})

test('test runs are recognised by program and script, not by folder', () => {
  const repo = makeRepo({ 'package.json': JSON.stringify({ scripts: { dev: 'vite', check: 'playwright test', unit: 'vitest' } }) })
  const kind = (...command: string[]) => { const t = testRun(command, repo.root); return t ? `${t.word}${t.drives ? ' with browser' : ''}` : null }
  try {
    for (const line of ['npm run dev', 'npm start', 'node playground/test/server.js', 'C:\\work\\tests\\python.exe -m uvicorn main:app', 'npx vite demo/test', 'cross-env NODE_ENV=test node server.js',
      'node server.js test', 'python manage.py runserver', 'npm run latest', 'node node_modules/vite/bin/vite.js']) assert.equal(kind(...line.split(' ')), null, line)
    for (const [line, word] of Object.entries({
      'npm test': 'test', 'npm t': 't', 'npm run -w web test:unit': 'test', 'yarn workspace foo test': 'test', 'npx vitest run': 'vitest', 'python -m pytest -q': 'pytest', 'python manage.py test': 'test',
      'node --test': 'test', 'node src/a.test.js': 'test', 'node node_modules/jest/bin/jest.js': 'jest', 'npx playwright test': 'playwright with browser', 'npm.cmd run test:e2e': 'e2e with browser',
      'npm run check': 'playwright with browser', 'node node_modules/@playwright/test/cli.js test': 'playwright with browser',
    })) assert.equal(kind(...line.split(' ')), word, line)
    assert.equal(kind('cd web && npm test'), 'test')
    assert.equal(kind('sh', '-c', 'npm test'), 'test')
    assert.equal(kind('node', '-e', 'run test'), null)
  } finally { repo.dispose() }
})

test('a "Hello World!" API is not the web page, and further pages are named', async () => {
  const seen: number[] = []
  const servers: http.Server[] = []
  const serve = (port: number, body: string, endless = false) => new Promise<void>((resolve) => {
    servers.push(http.createServer((_, r) => { seen.push(port); r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).write(body); if (!endless) r.end() }).listen(port, resolve))
  })
  let over = false
  const finder = new PageFinder(() => over)
  try {
    await serve(5641, 'Hello World!')
    finder.add(5641)
    setTimeout(() => void serve(5642, '<!doctype html><title>x</title>', true).then(() => finder.add(5642)), 2000)
    assert.equal((await finder.find()).url, 'http://localhost:5642/')
    assert.equal(finder.hint(), null)
    const others: string[] = []
    const done = finder.further((url) => others.push(url))
    await serve(5643, '<html><body>admin</body></html>')
    finder.add(5643)
    finder.add(5642)
    for (let i = 0; i < 50 && !others.length; i++) await new Promise((r) => setTimeout(r, 100))
    over = true
    await done
    assert.deepEqual(others, ['http://localhost:5643/'])
    assert.deepEqual(seen, [5641, 5642, 5643])
  } finally { over = true; servers.forEach((s) => { s.close(); s.closeAllConnections() }) }
})

test('a browser that ends at once is noticed at once', async () => {
  const profile = temp('ld-prof-')
  const began = Date.now()
  try {
    // Node does not know the options of a browser and ends.
    await assert.rejects(launchBrowser(process.execPath, path.join(profile, 'p')), /ended right after its start/)
    assert.ok(Date.now() - began < 15_000, `${Date.now() - began} ms`)
    assert.deepEqual(fs.readdirSync(profile).flatMap((f) => fs.readdirSync(path.join(profile, f))), [])
  } finally { remove(profile) }
})

test('a profile that is in use is left alone, and is free again after the browser ended', { skip: !findBrowser() && 'no browser installed' }, async () => {
  const folder = temp('ld-prof-')
  const profile = path.join(folder, 'p')
  const start = () => launchBrowser(findBrowser()!, profile, { headless: true })
  const stop = (b: Awaited<ReturnType<typeof start>>) => new Promise((r) => { b.process.once('exit', r); b.process.kill() })
  try {
    const [first, second] = [await start(), await start()]
    assert.notEqual(first.endpoint, second.endpoint)
    assert.deepEqual(fs.readdirSync(folder).sort(), ['p', 'p-2'])
    await Promise.all([stop(first), stop(second)])
    fs.writeFileSync(path.join(profile, 'ranyet.lock'), '999999999') // left behind by a ranyet that was killed
    await stop(await start())
    assert.deepEqual(fs.readdirSync(folder).sort(), ['p', 'p-2'])
  } finally { remove(folder) }
})
