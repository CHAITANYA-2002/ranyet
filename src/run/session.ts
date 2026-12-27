import type { ChildProcess } from 'node:child_process'
import path from 'node:path'
import { createAnalyzer } from '../analyze/index.ts'
import { Cdp } from '../browser/cdp.ts'
import { findBrowser, isAlive, launchBrowser } from '../browser/launch.ts'
import { isLocal } from '../browser/local.ts'
import { BrowserTracker } from '../browser/tracker.ts'
import { buildReport, type Report } from '../engine/report.ts'
import { mergeKept, NO_MEMORY, readMemory, tidyMemory, updateMemory, type Memory } from '../engine/memory.ts'
import { AWAY, Store, type FileView } from '../engine/store.ts'
import { headOf, isOnlyCommit, repoRoot, resolveBase, suggestBase } from '../git/repo.ts'
import { standInFor } from '../git/standin.ts'
import { DiffReader, type ChangedFile } from '../git/watch.ts'
import { toPosix } from '../text.ts'
import { Channel } from './channel.ts'
import { agentEnv, blindSpots, exitCode, startCommand, stopCommand } from './command.ts'

const DIFF_MS = 1000
const POLL_MS = 100
const SAVE_MS = 2000
const HEAD_MS = 3000

export interface SessionOptions { readonly cwd: string; readonly command: readonly string[]; readonly base?: string; /** Where the results of earlier runs of a repository are kept. */ readonly memoryOf?: (root: string) => string; /** Start as if there were no earlier runs. */ readonly fresh?: boolean; /** Only what is about to be committed. */ readonly staged?: boolean }

/** Files that a run without a repository used. Everything else in the folder is somebody else's homework. */
const isUsed = (v: FileView): boolean => v.status === 'tracked' || v.status === 'unclear'

/** One run of the user's command: reads the diff, collects what ran, and answers with reports. */
export class Session {
  readonly channel = new Channel()
  private readonly store: Store
  private reader: DiffReader
  private memory: Memory
  private isUnsaved = false
  private saves = 0
  /** The last commit has moved on since the start. */
  private hasMoved = false
  private head: string | null = null
  private headRead = 0
  /** Nothing is uncommitted and there is only one commit, so all of it counts. */
  isFirstCommit = false
  private readonly analyzer: ReturnType<typeof createAnalyzer>
  private readonly listeners = new Set<() => void>()
  private readonly portListeners = new Set<(port: number) => void>()
  private readonly timers: NodeJS.Timeout[] = []
  private child: ChildProcess | null = null
  private browser: { cdp: Cdp; tracker: BrowserTracker; process: ChildProcess } | null = null
  private refreshing: Promise<void> | null = null
  private running = false
  /** The lights are being cleared. The page hears of it when that is done. */
  private isClearing = false
  /** Programs with markers in them, and the last clearing each of them has heard of. */
  private readonly reporters = new Map<string, number>()
  /** Grows with every process or port that the command opens. */
  life = 0
  private files: readonly ChangedFile[] = []

  private constructor(readonly root: string, private commit: string | null, private readonly options: SessionOptions) {
    // A command that names its Python saves the search for one.
    this.analyzer = createAnalyzer(/^(python[\d.]*|py)(\.exe)?$/i.test(path.basename(options.command[0] ?? '')) ? options.command[0] : undefined)
    const cwd = toPosix(path.relative(root, path.resolve(options.cwd)))
    this.store = new Store(root, cwd.startsWith('..') ? '' : cwd, this.analyzer.analyze, this.analyzer.trouble)
    this.reader = new DiffReader(root, commit, options.staged)
    this.memory = options.memoryOf && !options.fresh ? readMemory(options.memoryOf(root)) : NO_MEMORY
    this.store.recall(this.memory.files)
  }

  static async open(options: SessionOptions): Promise<Session> {
    const root = path.resolve(await repoRoot(options.cwd))
    const session = new Session(root, await resolveBase(root, options.base), options)
    session.analyzer.hold(true)
    session.head = !session.hasRepository ? null : options.base ? await headOf(root) : session.commit
    session.headRead = Date.now()
    await session.refresh()
    if (!options.base && !options.staged && session.hasRepository && await isOnlyCommit(root, session.files.length > 0)) {
      session.isFirstCommit = true
      session.compareWith(null)
      await session.refresh()
    }
    session.channel.publish(session.store.control())
    session.timers.push(setInterval(() => session.collect(), POLL_MS), setInterval(() => { void session.refresh().catch(() => { /* git is busy, try again */ }); if (session.store.isWaiting()) session.changed() }, DIFF_MS), setInterval(() => session.save(), SAVE_MS))
    return session
  }

  onChange(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  onPort(listener: (port: number) => void): void { this.portListeners.add(listener) }
  private changed(): void { this.isUnsaved = true; if (!this.isClearing) for (const l of this.listeners) l() }

  /** Keeps what ran for the next run. Also while the command runs, because a terminal can be closed at any time. */
  save(): void {
    const { memoryOf, command } = this.options
    if (!memoryOf || !this.isUnsaved || !this.store.hasSeen) return
    this.isUnsaved = false
    const isFirst = this.saves === 0
    this.saves += 1
    const file = memoryOf(this.root)
    if (isFirst) tidyMemory(path.dirname(file))
    updateMemory(file, (last) => {
      // Another ranyet may have written here since: a server in one terminal, tests in the next one. A fresh start drops what was there only once.
      const found = isFirst && this.options.fresh ? NO_MEMORY : last
      return { version: 1, runs: isFirst ? found.runs + 1 : Math.max(found.runs, 1), last: { command: command.join(' '), time: new Date().toISOString() }, files: mergeKept(this.store.toKeep(), found.files) }
    })
  }
  /** Drops the results of earlier runs. */
  forget(): void {
    this.memory = NO_MEMORY
    this.store.recall({})
    if (this.options.memoryOf) updateMemory(this.options.memoryOf(this.root), () => NO_MEMORY)
    this.saves = 0
    this.changed()
  }
  private compareWith(commit: string | null): void { this.commit = commit; this.reader = new DiffReader(this.root, commit, this.options.staged) }
  /** Compares with the newest commit from now on. */
  async rebase(): Promise<void> {
    this.head = await headOf(this.root)
    this.compareWith(this.head)
    this.hasMoved = false
    await this.refresh()
    this.changed()
  }

  /** Calls made while a read is running share it, so a page load cannot queue up dozens of git runs. */
  refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      this.files = await this.reader.read()
      if (!this.options.base && this.hasRepository && Date.now() - this.headRead > HEAD_MS) {
        this.headRead = Date.now()
        const hasMoved = this.head !== await headOf(this.root)
        if (hasMoved !== this.hasMoved) { this.hasMoved = hasMoved; this.changed() }
      }
      this.prepare()
      if (this.store.update(this.files)) { this.channel.publish(this.store.control()); void this.browser?.tracker.follow(); this.changed() }
    })().finally(() => { this.refreshing = null })
    return this.refreshing
  }

  private isReleased = false
  /** Reading Python files takes a Python of its own. No agent needs the result, so the command does not have to wait for it. */
  private release(): void {
    if (this.isReleased) return
    this.isReleased = true
    this.analyzer.hold(false)
    this.prepare()
    this.store.retryAnalysis()
    this.channel.publish(this.store.control())
    this.changed()
  }

  private prepare(): void { this.analyzer.prepare(this.files.map((f) => ({ ...f, file: f.path }))) }

  collect(): void {
    const messages = this.channel.drain()
    for (const m of messages) {
      this.store.add(m)
      if (m.t === 'script') {
        // Modules are prepared in a thread of Node's own, and run in the main one.
        const from = m.script.replace(/-\d+$/, '').replace(/-loader$/, '-0')
        if (!this.reporters.has(from)) this.reporters.set(from, 0)
      }
      if (m.t !== 'note') continue
      if (m.note === 'cleared') this.reporters.set(m.from, m.epoch)
      if (m.note === 'hello' || m.note === 'port') this.life += 1
      if (m.note === 'port') for (const l of this.portListeners) l(m.port)
      // The project's own Python knows the syntax of its files best.
      if (m.note === 'hello' && m.language === 'python' && m.program && this.analyzer.usePython(m.program)) { this.prepare(); this.store.retryAnalysis(); this.channel.publish(this.store.control()) }
    }
    if (this.channel.broken) this.store.add({ t: 'note', note: 'blind', language: 'js', why: 'some of its records were lost' })
    if (messages.length) this.changed()
  }

  /** Waits for what is still on its way into the page, before the last report. */
  async settle(): Promise<void> { await this.browser?.tracker.settle() }

  /** The app has a page that is not being followed, for example because no browser could be started. */
  missPage(missed: boolean, why = AWAY): void { this.store.pageMissed = missed ? why : null; this.changed() }

  /** Whether code of the diff ran, or may have run. */
  get hasSeen(): boolean { return this.store.hasSeen }

  /** `toStderr`: keep standard output free for the result. */
  start(onOutput?: (chunk: Buffer) => void, toStderr = false): Promise<number> {
    for (const [language, why] of Object.entries(blindSpots(this.options.command, this.options.cwd)) as ['js' | 'python', string][]) this.store.add({ t: 'note', note: 'blind', language, why })
    const child = startCommand(this.options.command, this.options.cwd, agentEnv(this.channel), onOutput ? 'pipe' : toStderr ? 'stderr' : 'inherit')
    this.child = child
    this.running = true
    setImmediate(() => this.release())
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
    this.isClearing = true
    try {
      this.channel.publish(this.store.control())
      await this.browser?.tracker.clear()
      // Programs look for the signal a few times a second. What runs before they have seen it would stay dark.
      for (let i = 0; i < 25 && this.running && this.isUnheard(); i++) { await new Promise((r) => setTimeout(r, 40)); this.collect() }
    } finally { this.isClearing = false }
    this.changed()
  }

  /** Whether a running program with markers has not yet heard that the lights were cleared. */
  private isUnheard(): boolean {
    return [...this.reporters].some(([name, epoch]) => epoch < this.store.epoch && isAlive(Number(name.split('-')[1])))
  }

  /** Whether the diff holds any file. Asks for nothing else. */
  get hasChanges(): boolean { return this.files.length > 0 }

  report(): Report {
    this.release()
    const all = this.store.view()
    const used = this.hasRepository ? all : all.filter(isUsed)
    const shown = used.length ? used : all
    return buildReport(shown, {
      root: this.root, repo: path.basename(this.root), command: this.options.command.join(' '), repository: this.hasRepository, moved: this.hasMoved, commit: this.commit?.slice(0, 7) ?? null,
      base: this.options.base ?? (this.commit ? 'HEAD' : this.hasRepository ? 'an empty repository' : 'an empty folder'),
      epoch: this.store.epoch, running: this.running, time: new Date().toISOString(), runs: this.memory.runs, unused: all.filter((v) => v.status !== 'unsupported').length - shown.filter((v) => v.status !== 'unsupported').length,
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
    this.save()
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
