/** The command line tool with servers, browsers and Ctrl+C. */
import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findBrowser } from '../src/browser/launch.ts'
import { stopCommand } from '../src/run/command.ts'
import type { Report } from '../src/engine/report.ts'
import { CLI, python, testEnv } from './cli.ts'
import { makeRepo, type Repo } from './harness.ts'

const noBrowser = !findBrowser() && 'no browser installed'
const node = process.execPath
// Chrome on Windows does not start its debugging port in a home folder without this.
fs.mkdirSync(path.join(testEnv.HOME, 'AppData/Local'), { recursive: true })
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A server for plain files that ends by itself when /stop is asked for, so ranyet writes its report. */
const SERVER = `const http = require('http'), fs = require('fs')
http.createServer((q, r) => {
  if (q.url === '/stop') { r.end(); setTimeout(() => process.exit(), 200); return }
  if (q.url === '/app.js') console.log('sent app.js')
  try { const f = q.url === '/' ? 'index.html' : q.url.slice(1); r.setHeader('content-type', f.endsWith('.js') ? 'text/javascript' : 'text/html').end(fs.readFileSync(f)) } catch { r.statusCode = 404; r.end() }
}).listen(+process.argv[2] || +process.env.LD_PORT, () => console.log('ready'))
`
const HTML = '<!doctype html><link rel="icon" href="data:,"><title>x</title><script src="/app.js"></script>'

interface Live { readonly child: ChildProcess; text(): string; until(what: string, check: () => unknown, ms?: number): Promise<void>; readonly ended: Promise<number | null>; report(): Report; status(file: string): string | undefined }

const started = new Set<ChildProcess>()
/** Also after a failed check, nothing may stay behind. */
afterEach(() => { for (const child of started) stopCommand(child, 'SIGKILL'); started.clear() })

function live(repo: Repo, args: string[], env: NodeJS.ProcessEnv = {}): Live {
  const json = path.join(fs.mkdtempSync(path.join(testEnv.HOME, 'out-')), 'r.json')
  const child = spawn(node, [CLI, '--json', json, ...args], { cwd: repo.root, env: { ...testEnv, RANYET_HEADLESS: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  started.add(child)
  let out = ''
  for (const s of [child.stdout, child.stderr]) s.on('data', (c) => { out += c })
  const report = () => JSON.parse(fs.readFileSync(json, 'utf8')) as Report
  return {
    child, text: () => out, report, status: (file) => report().files.find((f) => f.path === file)?.status, ended: new Promise((r) => child.once('exit', r)),
    until: async (what, check, ms = 25_000) => {
      for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await Promise.resolve(check()).catch(() => false)) return
      assert.fail(`Timed out: ${what}\n${out}`)
    },
  }
}
const get = (port: number, route = '/') => fetch(`http://localhost:${port}${route}`).then((r) => r.text())
/** Ends the server through its own route, so nothing has to be stopped by force. */
async function finish(run: Live, port: number): Promise<void> {
  await get(port, '/stop').catch(() => null)
  await run.until('the end', () => run.child.exitCode !== null, 15_000)
}

test('JavaScript of a page that nobody follows is unsure, not "never loaded"', async () => {
  const repo = makeRepo()
  repo.write({ 'server.cjs': SERVER, 'index.html': HTML, 'app.js': "document.title = 'ran'\n", 'playground/test.cjs': "require('../server.cjs')\n", 'package.json': '{"scripts":{"check":"node plain.cjs && echo playwright test"}}', 'plain.cjs': 'console.log(1)\n' })
  try {
    const silent = live(repo, ['--no-browser', node, 'server.cjs', '5644'])
    const named = live(repo, [node, 'playground/test.cjs'], { LD_PORT: '5645' })
    const driver = live(repo, ['npm run check'])
    for (const [run, port] of [[silent, 5644], [named, 5645]] as const) {
      await run.until('server', () => get(port))
      await get(port, '/app.js')
      await wait(500)
      await finish(run, port)
      assert.equal(run.status('app.js'), 'unknown', run.text())
      assert.equal(run.report().files.find((f) => f.path === 'app.js')!.counts.never, 0)
    }
    await driver.ended
    assert.equal(driver.status('app.js'), 'unknown', driver.text())
    assert.match(named.text(), /no browser is opened, because "test"/)
    assert.equal(named.text().split('no browser is opened').length, 2)
    assert.match(driver.text(), /no browser is opened, because "playwright"/)
    assert.doesNotMatch(silent.text(), /no browser is opened/)
  } finally { repo.dispose() }
})

test('a program without any server still proves that a file was never loaded', async () => {
  const repo = makeRepo()
  repo.write({ 'main.cjs': 'console.log(1)\n', 'app.js': 'let a = 1\n' })
  try {
    const run = live(repo, [node, 'main.cjs'])
    await run.ended
    assert.equal(run.status('app.js'), 'not-loaded', run.text())
  } finally { repo.dispose() }
})

test('API and web app: the app is opened, further pages are named, and no wrong hint appears', { skip: noBrowser }, async () => {
  const repo = makeRepo()
  repo.write({
    'server.cjs': SERVER, 'index.html': HTML, 'app.js': "document.title = 'ran'\n",
    'all.cjs': `require('http').createServer((q, r) => r.setHeader('content-type', 'text/html; charset=utf-8').end('Hello World!')).listen(5646)
setTimeout(() => { process.argv[2] = '5647'; require('./server.cjs') }, 2000)
setTimeout(() => require('http').createServer((q, r) => r.setHeader('content-type', 'text/html').end('<!doctype html>admin')).listen(5648), 5000)
`,
  })
  try {
    const run = live(repo, [node, 'all.cjs'])
    await run.until('other page', () => /also found http:\/\/localhost:5648\//.test(run.text()))
    await wait(9000)
    await finish(run, 5647)
    assert.equal(run.status('app.js'), 'tracked', run.text())
    assert.doesNotMatch(run.text(), /not a web page|5646/)
  } finally { repo.dispose() }
})

test('two ranyets in one repository both follow their page', { skip: noBrowser }, async () => {
  const repo = makeRepo()
  repo.write({ 'server.cjs': SERVER, 'index.html': HTML, 'app.js': "document.title = 'ran'\n" })
  try {
    const runs = [5649, 5650].map((port) => [live(repo, [node, 'server.cjs', String(port)]), port] as const)
    await Promise.all(runs.map(([run, port]) => run.until('server', () => get(port))))
    await Promise.all(runs.map(([run]) => run.until('page', () => /sent app\.js/.test(run.text()))))
    await wait(1500)
    await Promise.all(runs.map(([run, port]) => finish(run, port)))
    for (const [run] of runs) assert.equal(run.status('app.js'), 'tracked', run.text())
  } finally { repo.dispose() }
})

/** Runs ranyet in a hidden console of its own, so that Ctrl+C reaches only ranyet and its command. */
const CONSOLE = `import ctypes, subprocess, sys
ctypes.windll.kernel32.SetConsoleCtrlHandler(None, False)
info = subprocess.STARTUPINFO()
info.dwFlags, info.wShowWindow = subprocess.STARTF_USESHOWWINDOW, 0
sys.exit(subprocess.run(sys.argv[2:], stdin=subprocess.DEVNULL, stdout=open(sys.argv[1], 'wb'), stderr=subprocess.STDOUT, startupinfo=info, creationflags=subprocess.CREATE_NEW_CONSOLE, timeout=40).returncode)
`
/** Presses Ctrl+C at the given times, as "uvicorn --reload" does with os.kill(pid, CTRL_C_EVENT), then says that it is still there. */
const PRESS = `import ctypes, signal, subprocess, sys, time
signal.signal(signal.SIGINT, lambda *_: None)
last = 0
for at in map(float, sys.argv[2:]):
    time.sleep(at - last)
    last = at
    ctypes.windll.kernel32.GenerateConsoleCtrlEvent(0, 0)
    if sys.argv[1] == 'reload':
        subprocess.Popen([sys.executable, '-c', 'import signal, time; signal.signal(signal.SIGINT, signal.SIG_IGN); time.sleep(3)'])
time.sleep(5)
print('survived', flush=True)
`
test('Windows: quick reloads do not stop the command, three quick Ctrl+C do', { skip: (process.platform !== 'win32' && 'only Windows') || (!python && 'no Python') }, async () => {
  const repo = makeRepo()
  repo.write({ 'console.py': CONSOLE, 'press.py': PRESS })
  const press = (name: string, ...args: string[]) => new Promise<string>((resolve) => {
    const out = path.join(repo.root, `${name}.log`)
    spawn(python!, ['console.py', out, node, CLI, '--no-browser', python!, 'press.py', ...args], { cwd: repo.root, env: testEnv, windowsHide: true }).once('exit', () => resolve(fs.readFileSync(out, 'utf8')))
  })
  try {
    const [pairs, reload, forced, once] = await Promise.all([
      press('pairs', 'quiet', '1', '1.8', '2.6', '3.4', '4.2'), press('reload', 'reload', '1', '1.2', '1.4'), press('forced', 'quiet', '1', '1.15', '1.3'), press('once', 'quiet', '1'),
    ])
    assert.match(pairs, /^survived/m)
    assert.match(reload, /^survived/m)
    assert.doesNotMatch(reload + pairs, /stopping your command/)
    // On a busy computer the presses can arrive too far apart, so this one may try again.
    let stopped = forced
    for (let i = 0; i < 2 && !/stopping your command/.test(stopped); i++) stopped = await press('forced', 'quiet', '1', '1.15', '1.3')
    assert.match(stopped, /stopping your command/)
    assert.doesNotMatch(stopped, /^survived/m)
    assert.match(once, /three times quickly[^]*^survived/m)
  } finally { repo.dispose() }
})

test('SIGINT sent to ranyet alone reaches the command', { skip: process.platform === 'win32' && 'not on Windows' }, async () => {
  const repo = makeRepo()
  repo.write({ 'srv.cjs': "process.on('SIGINT', () => { console.log('graceful'); process.exit(5) })\nsetInterval(() => {}, 1000)\nconsole.log('ready')\n" })
  // A session of its own has no terminal, as under a service manager or in CI.
  const run = spawn(node, [CLI, '--no-browser', node, 'srv.cjs'], { cwd: repo.root, env: testEnv, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    let out = ''
    run.stdout.on('data', (c) => { out += c; if (/ready/.test(String(c))) run.kill('SIGINT') })
    const timer = setTimeout(() => run.kill('SIGTERM'), 10_000)
    assert.equal(await new Promise((r) => run.once('exit', r)), 5)
    clearTimeout(timer)
    assert.equal(out.split('graceful').length, 2)
  } finally { repo.dispose() }
})

test('without a ps program, SIGTERM still stops everything', { skip: process.platform !== 'linux' && 'only Linux' }, async () => {
  const repo = makeRepo()
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-bin-'))
  for (const name of ['git', 'sh']) fs.symlinkSync(spawnSync('which', [name], { encoding: 'utf8' }).stdout.trim(), path.join(bin, name))
  repo.write({ 'run.sh': `"${node}" srv.cjs\necho end\n`, 'srv.cjs': "setInterval(() => {}, 1000)\nconsole.log('pid ' + process.pid)\n" })
  const run = spawn(node, [CLI, '--no-browser', 'sh', 'run.sh'], { cwd: repo.root, env: { ...testEnv, PATH: bin }, stdio: ['ignore', 'pipe', 'ignore'] })
  let pid = 0
  try {
    run.stdout.on('data', (c) => { pid ||= Number(/pid (\d+)/.exec(String(c))?.[1] ?? 0); if (pid) run.kill('SIGTERM') })
    await new Promise((r) => run.once('exit', r))
    await wait(300)
    assert.throws(() => process.kill(pid, 0), /ESRCH/)
  } finally { try { if (pid) process.kill(pid, 'SIGKILL') } catch { /* gone, as it should be */ } repo.dispose(); fs.rmSync(bin, { recursive: true, force: true }) }
})
