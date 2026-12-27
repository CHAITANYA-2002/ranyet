/** One run: starts the command and the browser, tells what happens, and delivers the result. */
import path from 'node:path'
import { baseOfRequest } from '../git/repo.ts'
import { startPanel } from '../server/server.ts'
import type { Args } from './args.ts'
import { CHECK_FAILED, misplaced } from './args.ts'
import { directCommand } from './direct.ts'
import { deliver, verdictOfCheck } from './finish.ts'
import { memoryOf, profileOf, replaceFile, reportOf } from './home.ts'
import { followInterrupts } from './interrupt.ts'
import { toJson } from './outputs.ts'
import { PageFinder, testRun } from './page.ts'
import { Session } from './session.ts'
import { mistakeIn, unknownProgram } from './suggest.ts'
import { summary } from './summary.ts'

type Say = (text: string) => void
const JSON_MS = 1000

/** `python x.py` ends by itself most of the time, and a link to a live page would be dead by then. */
const isScript = (command: readonly string[]): boolean => /^(python[\d.]*|py|node|tsx)(\.exe)?$/i.test(path.basename(command[0] ?? '')) && !command.includes('-m') && command.slice(1).some((w) => /\.(py|[cm]?[jt]s|tsx)$/i.test(w))
const wasInterrupted = (code: number): boolean => [130, 143, 137, 3221225786].includes(code)

export async function follow(args: Args, say: Say): Promise<number> {
  const cwd = process.cwd()
  const direct = directCommand(args.command, cwd)
  const command = direct?.command ?? args.command
  if (direct) say(`ranyet: starting ${direct.means}`)
  const lost = misplaced(args.command)
  if (lost) say(`ranyet: ${lost} went to your own command. If you meant ranyet, put it first: ranyet ${lost.split('=')[0]} ${args.command.filter((w) => w !== lost).join(' ')}`)

  const base = args.base ?? (args.staged ? undefined : await baseOfRequest(cwd).catch((error: Error) => { if (args.check) throw error; say(`ranyet: ${error.message}`); return null }) ?? undefined)
  const session = await Session.open({ cwd, command, base, memoryOf, fresh: args.fresh, staged: args.staged })
  // Whatever happens to ranyet, the user's server must not stay behind and block its port.
  process.on('exit', () => session.stopCommand('SIGKILL'))
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => { /* the reader of our output is gone */ })
  const panel = await startPanel(session, args.port)
  let over = false

  let isTold = false
  const tellPanel = () => { if (!isTold) { isTold = true; say(`ranyet: live view at ${panel.url}`) } }
  if (!session.hasRepository) say('ranyet: this folder has no git repository, so every line counts as new.')
  if (session.isFirstCommit) say('ranyet: there is only one commit and nothing changed since, so every line counts.')
  if (!isScript(command) || args.port) tellPanel()
  const older = session.hasChanges ? null : await session.suggestBase()
  if (!session.hasChanges) setTimeout(() => { if (!over && !session.hasChanges) say(`ranyet: ${args.staged ? 'nothing is staged. Run "git add", and the lines appear' : `nothing has changed since the last commit. Edit a file and its lines appear${older ? `, or start again with --base ${older} to look at committed work` : ''}`}.`) }, 1500).unref()

  if (args.json && args.json !== '-') {
    let timer: NodeJS.Timeout | null = null
    session.onChange(() => { timer ??= setTimeout(() => { timer = null; if (!over) replaceFile(args.json!, toJson(session.report())) }, JSON_MS); timer.unref() })
  }

  let started = true
  const ended = session.start(undefined, args.json === '-').catch((error: NodeJS.ErrnoException) => {
    started = false
    say(`ranyet: ${error.code === 'ENOENT' ? mistakeIn(args.command, cwd) ?? unknownProgram(args.command[0]!) : error.code === 'EACCES' && /WindowsApps/i.test(error.message) ? `${args.command[0]} is not installed. On Windows the name is usually "python".` : `could not start "${args.command.join(' ')}". ${error.message}`}`)
    return 127
  })
  followInterrupts(session, say)
  for (const signal of ['SIGTERM', 'SIGHUP'] as const) process.on(signal, () => { session.stopCommand('SIGTERM'); setTimeout(() => session.stopCommand('SIGKILL'), 3000).unref() })

  watchPages(session, args, command, direct?.page ?? null, panel.url, () => over, tellPanel, say)

  const code = await ended
  over = true
  if (!started) { panel.close(); await session.close(); return code }
  await session.refresh().catch(() => null)
  await session.settle()
  session.collect()
  const report = session.report()
  const reportFile = reportOf(session.root)
  if (code && !session.hasSeen && !wasInterrupted(code) && report.files.length) {
    const mistake = mistakeIn(args.command, cwd)
    say(`\nranyet: your command ended with exit code ${code} before any of your ${session.hasRepository ? 'changed ' : ''}code ran.${mistake ? ` ${mistake}` : ''}`)
    await deliver(report, args, null, say)
  } else {
    say(summary(report, { color: !!process.stderr.isTTY && !process.env.NO_COLOR, older, staged: args.staged }))
    await deliver(report, args, reportFile, say)
  }
  const failure = verdictOfCheck(report, args.check)
  if (failure) say(`\nranyet: check failed. ${failure}`)
  if (lost && /^--(check|strict)/.test(lost) && !args.check) say(`\nranyet: nothing was checked, because ${lost} stands behind your command.`)
  if (args.check && !report.files.length && process.env.CI) say('ranyet: there was nothing to check. In a pull request, compare with its target: --base origin/main')
  panel.close()
  await session.close()
  return code || (failure ? CHECK_FAILED : 0)
}

/** Finds the web page of the command and opens it in a browser of its own. */
function watchPages(session: Session, args: Args, command: readonly string[], page: string | null, panelUrl: string, isOver: () => boolean, tellPanel: () => void, say: Say): void {
  let followed = false
  const open = async (url: string) => {
    followed = true
    say(`ranyet: opening ${url}`)
    try {
      await session.openBrowser(url, panelUrl, { profile: profileOf(session.root), headless: !!process.env.RANYET_HEADLESS })
      say('ranyet: click around in the new window. Your normal browser is not followed. Press Ctrl+C here when you are done.')
    } catch (error) {
      followed = false
      session.missPage(true, `${(error as Error).message} Browser code could not be followed.`)
      say(`ranyet: ${(error as Error).message} Browser code cannot be followed.`)
    }
  }
  const finder = new PageFinder(isOver)
  const tests = testRun(command, process.cwd())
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
  session.onPort((port) => { if (port !== Number(new URL(panelUrl).port)) { tellPanel(); missPage(); finder.add(port) } })
  let opened = false
  const once = async (url: string) => { if (!opened) { opened = true; await open(url) } }
  if (page && args.browser && args.url === undefined) {
    session.onPort((port) => { if (port !== Number(new URL(panelUrl).port)) void once(`http://localhost:${port}${page}`) })
  } else if (watchesPage && args.url === undefined) {
    void finder.find().then(({ url }) => {
      if (!url || isOver()) return
      void finder.further((other) => say(`ranyet: also found ${other} (open it in the ranyet browser window to follow it too)`))
      return open(url)
    })
    setTimeout(() => { const hint = finder.hint(); if (hint && !isOver()) say(`ranyet: ${hint}`) }, 10_000).unref()
  } else if (watchesPage) {
    session.onPort((port) => { if (port === Number(new URL(args.url!).port || (args.url!.startsWith('https') ? 443 : 80))) void once(args.url!) })
    setTimeout(() => { if (!isOver()) void once(args.url!) }, 5000).unref()
  }
}
