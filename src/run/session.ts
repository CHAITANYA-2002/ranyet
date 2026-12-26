import type { ChildProcess } from 'node:child_process'
import path from 'node:path'
import { createAnalyzer } from '../analyze/index.ts'
import { Cdp } from '../browser/cdp.ts'
import { findBrowser, launchBrowser } from '../browser/launch.ts'
import { isLocal } from '../browser/local.ts'
import { BrowserTracker } from '../browser/tracker.ts'
import { buildReport, type Report } from '../engine/report.ts'
import { Store } from '../engine/store.ts'
import { repoRoot, resolveBase, suggestBase } from '../git/repo.ts'
import { standInFor } from '../git/standin.ts'
import { DiffReader, type ChangedFile } from '../git/watch.ts'
import { toPosix } from '../text.ts'
import { Channel } from './channel.ts'
import { agentEnv, blindSpots, exitCode, startCommand, stopCommand } from './command.ts'

const DIFF_MS = 1000
const POLL_MS = 100

export interface SessionOptions { readonly cwd: string; readonly command: readonly string[]; readonly base?: string }

/** One run of the user's command: reads the diff, collects what ran, and answers with reports. */
export class Session {
  readonly channel = new Channel()
  private readonly store: Store
  private readonly reader: DiffReader
  private readonly analyzer = createAnalyzer()
  private readonly listeners = new Set<() => void>()
  private readonly portListeners = new Set<(port: number) => void>()
  private readonly timers: NodeJS.Timeout[] = []
  private child: ChildProcess | null = null
  private browser: { cdp: Cdp; tracker: BrowserTracker; process: ChildProcess } | null = null
  private refreshing: Promise<void> | null = null
  private running = false
  /** Grows with every process or port that the command opens. */
  life = 0
  private files: readonly ChangedFile[] = []

  private constructor(readonly root: string, private readonly commit: string | null, private readonly options: SessionOptions) {
    const cwd = toPosix(path.relative(root, path.resolve(options.cwd)))
    this.store = new Store(root, cwd.startsWith('..') ? '' : cwd, this.analyzer.analyze)
    this.reader = new DiffReader(root, commit)
  }

  static async open(options: SessionOptions): Promise<Session> {
    const root = path.resolve(await repoRoot(options.cwd))
    const session = new Session(root, await resolveBase(root, options.base), options)
    await session.refresh()
    session.channel.publish(session.store.control())
    session.timers.push(setInterval(() => session.collect(), POLL_MS), setInterval(() => { void session.refresh().catch(() => { /* git is busy, try again */ }); if (session.store.isWaiting()) session.changed() }, DIFF_MS))
    return session
  }

  onChange(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  onPort(listener: (port: number) => void): void { this.portListeners.add(listener) }
  private changed(): void { for (const l of this.listeners) l() }

  /** Calls made while a read is running share it, so a page load cannot queue up dozens of git runs. */
  refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      this.files = await this.reader.read()
      this.prepare()
      if (this.store.update(this.files)) { this.channel.publish(this.store.control()); this.changed() }
    })().finally(() => { this.refreshing = null })
    return this.refreshing
  }

  private prepare(): void { this.analyzer.prepare(this.files.map((f) => ({ ...f, file: f.path }))) }

  collect(): void {
    const messages = this.channel.drain()
    for (const m of messages) {
      this.store.add(m)
      if (m.t !== 'note') continue
      if (m.note === 'hello' || m.note === 'port') this.life += 1
      if (m.note === 'port') for (const l of this.portListeners) l(m.port)
      // The project's own Python knows the syntax of its files best.
      if (m.note === 'hello' && m.language === 'python' && m.program && this.analyzer.usePython(m.program)) { this.prepare(); this.store.retryAnalysis(); this.channel.publish(this.store.control()) }
    }
    if (this.channel.broken) this.store.add({ t: 'note', note: 'blind', language: 'js', why: 'some of its records were lost' })
    if (messages.length) this.changed()
  }

  /** The app has a page that is not being followed, for example because no browser could be started. */
  missPage(missed: boolean): void { this.store.pageMissed = missed; this.changed() }

  start(onOutput?: (chunk: Buffer) => void): Promise<number> {
    for (const [language, why] of Object.entries(blindSpots(this.options.command, this.options.cwd)) as ['js' | 'python', string][]) this.store.add({ t: 'note', note: 'blind', language, why })
    const child = startCommand(this.options.command, this.options.cwd, agentEnv(this.channel), onOutput ? 'pipe' : 'inherit')
    this.child = child
    this.running = true
    if (onOutput) for (const s of [child.stdout, child.stderr]) s?.on('data', onOutput)
    return new Promise((resolve, reject) => {
      child.once('error', (error) => { this.running = false; reject(error) })
      // Not "close": that would wait for background processes that keep the output open.
      child.once('exit', (code, signal) => { this.running = false; this.collect(); this.store.isOver = true; this.changed(); resolve(exitCode(code, signal)) })
    })
  }

  async openBrowser(appUrl: string, panelUrl: string | null, options: { profile: string; headless?: boolean }): Promise<{ cdp: Cdp; tracker: BrowserTracker }> {
    const executable = findBrowser()
    if (!executable) throw new Error('No Chrome, Edge, Brave or Chromium was found. Set RANYET_BROWSER to its path.')
    const launched = await launchBrowser(executable, options.profile, options)
    const cdp = await Cdp.connect(launched.endpoint)
    const tracker = new BrowserTracker(cdp, {
      control: () => this.store.control(),
      refresh: () => this.refresh(),
      emit: (m) => { this.store.add(m); this.changed() },
    }, { ignoredOrigin: panelUrl ? new URL(panelUrl).origin : 'none:', trustLocal: isLocal(appUrl) && appUrl.startsWith('https:') })
    this.browser = { cdp, tracker, process: launched.process }
    this.store.add({ t: 'note', note: 'active', language: 'js' })
    this.missPage(false)
    cdp.on('closed', () => { this.browser = null; this.changed() })
    await tracker.start()
    if (panelUrl) await cdp.send('Target.createTarget', { url: panelUrl, newWindow: true })
    const app = await tracker.open(appUrl, !options.headless)
    const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets')
    for (const t of targetInfos) if (t.type === 'page' && t.url === 'about:blank' && t.targetId !== app) await cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => null)
    return { cdp, tracker }
  }

  async mark(): Promise<void> {
    this.collect()
    this.store.mark()
    this.channel.publish(this.store.control())
    await this.browser?.tracker.clear()
    this.changed()
  }

  report(): Report {
    return buildReport(this.store.view(), {
      root: this.root, repo: path.basename(this.root), command: this.options.command.join(' '),
      base: this.options.base ?? (this.commit ? 'HEAD' : this.hasRepository ? 'empty repository' : 'an empty folder'), epoch: this.store.epoch, running: this.running, time: new Date().toISOString(),
    })
  }

  /** False in a folder without git, where every line counts as new. */
  get hasRepository(): boolean { return !standInFor(this.root).GIT_DIR }
  /** What to pass to --base when there is nothing uncommitted. */
  suggestBase(): Promise<string | null> { return suggestBase(this.root).catch(() => null) }
  get isRunning(): boolean { return this.running }
  /** Passes Ctrl+C on to the command itself, as if ranyet was not there. */
  interrupt(): void { if (this.running) this.child?.kill('SIGINT') }
  stopCommand(signal?: 'SIGTERM' | 'SIGKILL'): void { if (this.child) stopCommand(this.child, signal) }

  async close(): Promise<void> {
    this.stopCommand()
    this.timers.forEach(clearInterval)
    this.collect()
    const { browser } = this
    if (browser) {
      // Its profile is free again only when the process is gone.
      const gone = new Promise<void>((resolve) => { if (browser.process.exitCode !== null) resolve(); else browser.process.once('exit', () => resolve()) })
      await Promise.race([browser.cdp.send('Browser.close').catch(() => null).then(() => gone), new Promise((r) => setTimeout(r, 2000))])
      browser.cdp.close()
      if (browser.process.exitCode === null && browser.process.kill()) await Promise.race([gone, new Promise((r) => setTimeout(r, 1000))])
    }
    this.channel.dispose()
  }
}
