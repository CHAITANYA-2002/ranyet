import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findBrowser } from './browser/launch.ts'
import { HELP, parseArgs, type Args } from './run/args.ts'
import { PageFinder, testRun } from './run/page.ts'
import { Session } from './run/session.ts'
import { suggestCommand } from './run/suggest.ts'
import { summary } from './run/summary.ts'
import { pageHtml, publicCommand } from './server/html.ts'
import { startPanel } from './server/server.ts'
import { DIST } from './paths.ts'

const HOME = path.join(os.homedir(), '.ranyet')

const say = (text: string) => { try { process.stderr.write(`${text}\n`) } catch { /* nobody is reading */ } }

/** Reports hold source code, so only the user may read them. */
function writeFile(file: string, text: string): string {
  const full = path.resolve(file)
  fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 })
  fs.writeFileSync(full, text, { mode: 0o600 })
  return full
}

/** Snap browsers may not write to hidden folders. */
const profileFolder = (id: string): string =>
  (process.platform === 'linux' && fs.realpathSync(findBrowser() ?? '/').includes('/snap') ? path.join(os.homedir(), 'snap/chromium/common/ranyet', id) : path.join(HOME, 'profiles', id))

/** Whether Ctrl+C in a terminal reaches this process, and with it the command. */
function inForeground(): boolean {
  try {
    if (process.platform === 'linux') {
      const [, , group, , , front] = fs.readFileSync('/proc/self/stat', 'utf8').replace(/^.*\) /s, '').split(' ')
      return group === front
    }
    const [group, front] = execFileSync('ps', ['-o', 'pgid=', '-o', 'tpgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim().split(/\s+/)
    return group === front
  } catch { return !!process.stdin.isTTY }
}

/**
 * The terminal already sent Ctrl+C to the command as well. It gets the time it needs to finish, and a second one
 * in a row forces a stop. On Windows some servers send Ctrl+C to the whole console for a normal reload, so there
 * it takes three quick ones, and a command that starts something new afterwards is reloading, not hanging.
 */
function followInterrupts(session: Session): void {
  let times: number[] = []
  let hinted = false
  const force = () => { say('\nranyet: stopping your command.'); session.stopCommand('SIGKILL') }
  process.on('SIGINT', () => {
    const now = Date.now()
    times = [...times, now].slice(-10)
    const quick = (count: number, ms: number) => times.length >= count && now - times.at(-count)! <= ms
    if (process.platform !== 'win32') {
      if (quick(2, 1500)) force()
      else if (!inForeground()) setTimeout(() => session.interrupt(), 300) // only ranyet got it
      return
    }
    const { life } = session
    const hangs = () => session.isRunning && session.life === life && times.at(-1) === now
    if (quick(10, 1500)) force() // the keys are held down
    else if (quick(3, 700)) setTimeout(() => { if (hangs()) force() }, 1500)
    else setTimeout(() => { if (!hinted && hangs()) { hinted = true; say('ranyet: your command is still running. Press Ctrl+C three times quickly to force it to stop.') } }, 2500)
  })
}

async function run(args: Args): Promise<number> {
  const session = await Session.open({ cwd: process.cwd(), command: args.command, base: args.base })
  // Whatever happens to ranyet, the user's server must not stay behind and block its port.
  process.on('exit', () => session.stopCommand('SIGKILL'))
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => { /* the reader of our output is gone */ })
  const panel = await startPanel(session, args.port)
  const id = `${path.basename(session.root)}-${createHash('sha1').update(session.root).digest('hex').slice(0, 8)}`
  let over = false

  if (!session.hasRepository) say('ranyet: this folder has no git repository, so every line counts as new.')
  say(`ranyet: live view at ${panel.url}`)
  const base = session.report().files.length ? null : await session.suggestBase()
  if (!session.report().files.length) setTimeout(() => { if (!over && !session.report().files.length) say(`ranyet: nothing has changed since the last commit. Edit a file and its lines appear${base ? `, or start again with --base ${base} to look at committed work` : ''}.`) }, 1500).unref()
  let started = true
  const command = session.start().catch((error: NodeJS.ErrnoException) => {
    started = false
    say(`ranyet: ${error.code === 'ENOENT' ? `there is no program called "${args.command[0]}".` : `could not start "${args.command.join(' ')}". ${error.message}`}`)
    return 127
  })

  followInterrupts(session)
  for (const signal of ['SIGTERM', 'SIGHUP'] as const) process.on(signal, () => { session.stopCommand('SIGTERM'); setTimeout(() => session.stopCommand('SIGKILL'), 3000).unref() })

  let followed = false
  const open = async (url: string) => {
    followed = true
    try {
      await session.openBrowser(url, panel.url, { profile: profileFolder(id), headless: !!process.env.RANYET_HEADLESS })
      say(`ranyet: opened ${url} in a window of its own. Click around there: your normal browser is not followed.`)
    } catch (error) {
      followed = false
      session.missPage(true)
      say(`ranyet: ${(error as Error).message} Browser code cannot be followed.`)
    }
  }
  const finder = new PageFinder(() => over)
  const tests = testRun(args.command, process.cwd())
  const watchesPage = args.browser && (args.url !== undefined || !tests)
  /** Pages may run in a browser that is not followed, so JavaScript that was never seen proves nothing. */
  let missed = false
  const missPage = () => {
    if (followed) return
    session.missPage(true)
    if (args.browser && !watchesPage && !missed) say(`ranyet: no browser is opened, because "${tests!.word}" looks like a test run. Add --url <address> to open one.`)
    missed = true
  }
  if (tests?.drives) missPage()
  session.onPort((port) => { if (port !== Number(new URL(panel.url).port)) { missPage(); finder.add(port) } })
  if (watchesPage && args.url === undefined) {
    void finder.find().then(({ url }) => {
      if (!url || over) return
      void finder.further((other) => say(`ranyet: also found ${other} (open it in the ranyet browser window to follow it too)`))
      return open(url)
    })
    setTimeout(() => { const hint = finder.hint(); if (hint && !over) say(`ranyet: ${hint}`) }, 12_000).unref()
  } else if (watchesPage) {
    session.onPort((port) => { if (port === Number(new URL(args.url!).port || (args.url!.startsWith('https') ? 443 : 80))) void once(args.url!) })
    setTimeout(() => { if (!over) void once(args.url!) }, 5000).unref()
  }
  let opened = false
  async function once(url: string) { if (opened) return; opened = true; await open(url) }

  const code = await command
  over = true
  if (!started) { panel.close(); await session.close(); return code }
  await session.refresh().catch(() => null)
  session.collect()
  const report = session.report()
  say(summary(report, !!process.stderr.isTTY && !process.env.NO_COLOR, base))
  if (report.files.length) say(`\nReport: ${writeFile(args.html ?? path.join(HOME, 'reports', `${id}.html`), pageHtml({ report }))}`)
  if (args.json) say(`JSON: ${writeFile(args.json, JSON.stringify({ ...report, command: publicCommand(report.command) }, null, 2))}`)
  panel.close()
  await session.close()
  return code
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2))
  if (args.version) { console.log((JSON.parse(fs.readFileSync(path.join(DIST, '..', 'package.json'), 'utf8')) as { version: string }).version); return 0 }
  if (args.help || !args.command.length) {
    const idea = args.help ? null : suggestCommand(process.cwd())
    console.log(idea ? `Put ranyet in front of the command you already use. In this folder, try:\n\n  ${idea}\n\n${HELP}` : HELP)
    return args.help ? 0 : 2
  }
  return run(args)
}

main().then((code) => process.exit(code), (error: Error) => { say(`ranyet: ${error.message}`); process.exit(1) })
