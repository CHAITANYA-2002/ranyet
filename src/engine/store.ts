import type { AgentNote, Analysis, Control, HitRecord, Language, LineState, Mark, Region, Runtime, ScriptRecord, TakenRecord, ThrowRecord, UnclearRecord } from '../types.ts'
import { hashText, normalizeText } from '../text.ts'
import { watchRanges } from '../analyze/lookup.ts'
import type { Message } from '../run/channel.ts'
import type { ChangedFile } from '../git/watch.ts'
import { alignLines, changedLines, diffHunks, type Hunk } from './lines.ts'
import { judgeRegions, lineState, linkMarks, scopeOf, type Judgement, type Links, type RegionState } from './judge.ts'

export type Analyzer = (file: string, text: string, language: Language) => Analysis | null

/** One exact text of a file that was seen running. */
interface Version { readonly hash: string; readonly text: string; readonly analysis: Analysis; /** By their markers. */ readonly builds: Map<string, Build> }
/**
 * One way in which a version was compiled. The server and the browser may run different builds of a file, and
 * a line that one of them cannot follow must not count as never only because it stayed silent in the other.
 */
interface Build { readonly marks: readonly Mark[]; readonly epochs: readonly Set<number>[]; readonly taken: boolean[]; readonly links: Links; /** Processes that loaded it, or the browser. */ readonly origins: Set<string>; readonly since: number }
const originOf = (script: string): string => /^(node-\d+|web)/.exec(script)?.[0] ?? script
interface Tracked { readonly change: ChangedFile; readonly hash: string; readonly hunks: readonly Hunk[]; readonly changed: readonly number[]; readonly analysis: Analysis | null }

/** unclear: it ran, but in a way that could not be followed. unknown: nobody can say whether it ran. */
export type FileStatus = 'tracked' | 'not-loaded' | 'unclear' | 'unknown' | 'unsupported' | 'unparsed'
export interface LineView { readonly state: LineState; /** Ran after the last mark. */ readonly recent: boolean; /** Uncaught error from this line. */ readonly error: string | null }
export interface FileView {
  readonly path: string
  readonly change: ChangedFile['status']
  readonly status: FileStatus
  /** Why some lines cannot be judged. */
  readonly why: string | null
  readonly runtimes: readonly Runtime[]
  readonly hunks: readonly Hunk[]
  /** Keyed by line number, changed lines only. */
  readonly lines: ReadonlyMap<number, LineView>
}

const LANGUAGE_NAME: Record<Language, string> = { js: 'JavaScript', python: 'Python' }
const EMPTY: Judgement = { regions: [], at: () => 'none' }
/** Prepared, but not even its first signal arrived: it did not run yet, or it ran where nobody listens. */
const isSilent = (b: Build): boolean => b.marks.some((m) => m.mark === 'alive') && !b.epochs.some((e) => e.size)
/** Tools such as tsx throw a prepared text away and run another one. The unused one says nothing. */
function builtAndUsed({ builds }: Version): Build[] {
  const all = [...builds.values()]
  const alive = new Set(all.filter((b) => !isSilent(b)).flatMap((b) => [...b.origins]))
  return all.filter((b) => !isSilent(b) || [...b.origins].some((o) => !alive.has(o)))
}
const unproven = (analysis: Analysis): Judgement => {
  const regions = analysis.regions.map((r): RegionState => (r.kind === 'none' ? 'none' : 'unsure'))
  return { regions, at: (id) => regions[id]! }
}
/** A hit may arrive a little before the script it belongs to. After this time the script counts as lost. */
const LOST_MS = 3000
const AWAY = 'It may have run in a browser that ranyet does not follow.'

export class Store {
  private files = new Map<string, Tracked>()
  /** Every text that each file had on disk while watching, and in the base commit. */
  private readonly texts = new Map<string, Set<string>>()
  private readonly versions = new Map<string, Map<string, Version>>()
  /** null: a script that could not be read, so its hits mean nothing. */
  private readonly scripts = new Map<string, Build | null>()
  private readonly runtimes = new Map<string, Set<Runtime>>()
  /** Hits that arrived before the script they belong to. Threads of a process write to separate files. */
  private readonly early = new Map<string, { readonly since: number; readonly hits: HitRecord[] }>()
  private readonly doubts = new Map<string, Map<string, Omit<UnclearRecord, 'file'>>>()
  private readonly sources = new Map<string, { readonly script: string; readonly hash: string }[]>()
  private readonly errors = new Map<string, { hash: string; line: number; message: string }[]>()
  private readonly alignments = new Map<string, Map<number, number>>()
  private readonly active = new Set<Language>()
  private readonly blind = new Map<Language, string>()
  /** The app has a web page, but no browser is being followed. */
  pageMissed = false
  private cached: Control | null = null
  epoch = 1

  constructor(private readonly root: string, private readonly cwd: string, private readonly analyze: Analyzer) {}

  /** Returns true when anything visible changed. */
  update(changes: readonly ChangedFile[]): boolean {
    let dirty = changes.length !== this.files.size
    const next = new Map<string, Tracked>()
    for (const change of changes) {
      const hash = hashText(change.text)
      const old = this.files.get(change.path)
      if (old && old.hash === hash && old.change.status === change.status && String(old.change.twins) === String(change.twins)) { next.set(change.path, old); continue }
      dirty = true
      this.texts.set(change.path, (this.texts.get(change.path) ?? new Set([hashText(change.baseText)])).add(hash))
      const hunks = change.language ? diffHunks(change.baseText, change.text) : []
      next.set(change.path, { change, hash, hunks, changed: changedLines(hunks), analysis: change.language ? this.analyze(change.path, change.text, change.language) : null })
    }
    this.files = next
    if (dirty) this.cached = null
    return dirty
  }

  /** Files that could not be read before, for example because only the project's own Python knows their syntax. */
  retryAnalysis(): void {
    for (const [name, f] of this.files) {
      if (f.analysis || !f.change.language) continue
      const analysis = this.analyze(name, f.change.text, f.change.language)
      if (analysis) { this.files.set(name, { ...f, analysis }); this.cached = null }
    }
  }

  control(): Control { return (this.cached ??= this.buildControl()) }

  private buildControl(): Control {
    const files = [...this.files.values()].filter((f) => f.change.language).map((f) => [f.change.path, {
      hash: f.hash, twins: f.change.twins, ranges: f.analysis ? watchRanges(f.analysis, f.changed) : [],
      long: f.analysis ? [...new Set(f.analysis.regions.filter((r) => r.end.line > r.start.line).map((r) => r.start.line))] : [],
    }] as const)
    return { epoch: this.epoch, root: this.root, cwd: this.cwd, files: Object.fromEntries(files) }
  }

  add(message: Message): void {
    if (message.t === 'script') this.addScript(message)
    else if (message.t === 'hit') this.addHit(message)
    else if (message.t === 'taken') this.addTaken(message)
    else if (message.t === 'throw') this.addThrow(message)
    else if (message.t === 'unclear') this.addUnclear(message)
    else this.addNote(message)
  }

  private addScript(record: ScriptRecord): void {
    const text = normalizeText(record.text)
    const hash = hashText(text)
    const byHash = this.versions.get(record.file) ?? new Map<string, Version>()
    let version = byHash.get(hash)
    if (!version) {
      const analysis = this.analyze(record.file, text, record.runtime === 'python' ? 'python' : 'js')
      if (!analysis) {
        this.scripts.set(record.script, null)
        this.early.delete(record.script)
        this.addUnclear({ file: record.file, why: 'This file could not be read.', hash })
        return
      }
      version = { hash, text, analysis, builds: new Map() }
      byHash.set(hash, version)
    }
    this.versions.set(record.file, byHash)
    this.active.add(record.runtime === 'python' ? 'python' : 'js')
    this.runtimes.set(record.file, (this.runtimes.get(record.file) ?? new Set()).add(record.runtime))
    const { marks } = record
    const key = JSON.stringify(marks)
    const build = version.builds.get(key) ?? { marks, epochs: marks.map(() => new Set<number>()), taken: marks.map(() => false), links: linkMarks(version.analysis, marks), origins: new Set<string>(), since: Date.now() }
    build.origins.add(originOf(record.script))
    version.builds.set(key, build)
    this.sources.set(record.file, [...(this.sources.get(record.file) ?? []), { script: record.script, hash }])
    this.scripts.set(record.script, build)
    const early = this.early.get(record.script)
    this.early.delete(record.script)
    for (const hit of early?.hits ?? []) this.addHit(hit)
  }

  private addHit(hit: HitRecord): void {
    const { script, mark, epoch } = hit
    const build = this.scripts.get(script)
    if (build === undefined) {
      const early = this.early.get(script) ?? { since: Date.now(), hits: [] }
      early.hits.push(hit)
      this.early.set(script, early)
    } else build?.epochs[mark]?.add(epoch)
  }
  private addTaken({ script, marks }: TakenRecord): void {
    const build = this.scripts.get(script)
    if (build) for (const m of marks) if (m < build.taken.length) build.taken[m] = true
  }
  /** The command has ended, so nothing can arrive any more. */
  isOver = false
  /** A script needs a moment between loading and running. */
  private isDead(b: Build): boolean { return isSilent(b) && (this.isOver || Date.now() - b.since > LOST_MS) }
  /** True while time alone can change an answer. */
  isWaiting(): boolean {
    const isRecent = (since: number) => Date.now() - since < LOST_MS + 1500
    return [...this.early.values()].some((e) => isRecent(e.since)) || [...this.versions.values()].some((all) => [...all.values()].some((v) => [...v.builds.values()].some((b) => isRecent(b.since) && isSilent(b))))
  }
  private hasLost(): boolean { return [...this.early.values()].some((e) => this.isOver || Date.now() - e.since > LOST_MS) }

  private addThrow({ file, line, message }: ThrowRecord): void {
    const hash = this.files.get(file)?.hash
    if (hash) this.errors.set(file, [...(this.errors.get(file) ?? []).filter((e) => e.line !== line), { hash, line, message }])
  }
  private addUnclear({ file, ...doubt }: UnclearRecord): void {
    const known = this.doubts.get(file) ?? new Map<string, Omit<UnclearRecord, 'file'>>()
    const key = `${doubt.unless}|${doubt.hash}`
    // The first reason is the closest to the cause.
    if (!known.has(key)) known.set(key, doubt)
    this.doubts.set(file, known)
  }
  private addNote(note: AgentNote): void {
    if (note.note === 'active') this.active.add(note.language)
    if (note.note === 'blind' && !this.blind.has(note.language)) this.blind.set(note.language, note.why)
  }

  mark(): void { this.epoch += 1; this.cached = null }

  private align(from: Version, to: Tracked): Map<number, number> {
    const key = `${from.hash}>${to.hash}`
    const made = this.alignments.get(key) ?? alignLines(from.text, to.change.text)
    this.alignments.set(key, made)
    return made
  }

  /** Verdicts for the current text, with results of older versions for code that did not change. */
  private judge(file: Tracked, only?: number): Judgement {
    const analysis = file.analysis!
    const results = [...(this.versions.get(file.change.path)?.values() ?? [])].flatMap((v) => builtAndUsed(v).map((b): Judgement => {
      const judged = only === undefined && this.isDead(b) ? unproven(v.analysis) : judgeRegions({ analysis: v.analysis, links: b.links, marks: b.marks, taken: b.taken, hit: b.epochs.map((e) => (only === undefined ? e.size > 0 : e.has(only))) })
      return v.hash === file.hash ? judged : this.carry(v, judged, file)
    }))
    if (!results.length) return EMPTY
    const pick = (states: readonly RegionState[]): RegionState =>
      (['ran', 'spare', 'unsure', 'never'] as const).find((s) => states.includes(s)) ?? 'none'
    return {
      regions: analysis.regions.map((_, i) => pick(results.map((r) => r.regions[i] ?? 'none'))),
      at: (id, line) => pick(results.map((r) => r.at(id, line))),
    }
  }

  /** A region keeps its result when its own lines and the conditions around it are the same as before. */
  private carry(v: Version, judged: Judgement, file: Tracked): Judgement {
    const lines = this.align(v, file)
    const regions = v.analysis.regions
    const kept = (from: number, to: number): number | null => {
      const first = lines.get(from)
      if (first === undefined) return null
      for (let l = from; l <= to; l++) if (lines.get(l) !== first + l - from) return null
      return first
    }
    const headKept = new Map<number, boolean>()
    const heads = (id: number | null): boolean => {
      if (id === null) return true
      const known = headKept.get(id)
      if (known !== undefined) return known
      const r = regions[id]!
      const same = ((r.kind === 'none' && r.type !== 'SwitchCase') || kept(r.start.line, r.head ?? r.start.line) !== null) && (r.hoisted === true || heads(r.parent))
      headKept.set(id, same)
      return same
    }
    // What is inside an `if` or a loop is judged on its own, so only the part before it must be the same.
    const last = (r: Region) => r.head ?? r.end.line
    const keyOf = (r: Region, shift: number) => `${r.kind}:${r.type}:${r.guard}:${r.start.line + shift}:${r.start.col}:${last(r) + shift}:${r.head === undefined ? r.end.col : ''}`
    const byStart = new Map(file.analysis!.regions.map((r) => [keyOf(r, 0), r.id]))
    const from = new Map<number, { id: number; shift: number }>()
    regions.forEach((r, i) => {
      const first = kept(r.start.line, last(r))
      if (first === null || !heads(r.parent)) return
      const shift = first - r.start.line
      const id = byStart.get(keyOf(r, shift))
      if (id !== undefined) from.set(id, { id: i, shift })
    })
    // A new or changed way out in front of a line can keep it from running, so what ran before says nothing.
    const now = file.analysis!.regions
    const doors = now.filter((r) => r.exits && !from.has(r.id)).map((r) => ({ at: r.start.line, scope: scopeOf(now, r.id) }))
    for (const id of doors.length ? [...from.keys()] : []) {
      const [line, scope] = [now[id]!.start.line, scopeOf(now, id)]
      if (doors.some((d) => d.scope === scope && d.at < line)) from.delete(id)
    }
    return {
      regions: file.analysis!.regions.map((_, i) => { const old = from.get(i); return old ? judged.regions[old.id]! : 'none' }),
      at: (id, line) => { const old = from.get(id); return old ? judged.at(old.id, line - old.shift) : 'none' },
    }
  }

  /** Why silence about this file does not prove that it never ran, or null when it does. */
  private doubt(file: Tracked): string | null {
    const { path, language } = file.change
    for (const { why, unless, hash } of this.doubts.get(path)?.values() ?? []) {
      if (hash && hash !== file.hash) continue
      if (unless === undefined || !this.sources.get(path)?.some((s) => s.script.startsWith(unless) && (!hash || s.hash === hash))) return why
    }
    const versions = [...(this.versions.get(path)?.keys() ?? [])]
    if (versions.some((h) => !this.texts.get(path)!.has(h)) && !versions.includes(file.hash)) return 'The code that ran differs from this file.'
    if ([...this.versions.get(path)?.values() ?? []].some((v) => v.hash === file.hash && [...v.builds.values()].every((b) => this.isDead(b)))) return 'It was loaded, but ranyet got no signal that it began to run.'
    const lost = this.hasLost()
    const why = this.blind.get(language!) ?? (language === 'js' && lost ? 'some of its records were lost' : undefined)
    if (why && (language === 'python' || lost || !versions.length)) return `ranyet may have missed it: ${why}.`
    // A component that the server rendered goes on in the browser.
    if (versions.length) return language === 'js' && this.pageMissed && !this.runtimes.get(path)?.has('browser') && /\.[jt]sx$/.test(path) ? AWAY : null
    if (!this.active.has(language!)) return `ranyet could not look inside this command, or it ran no ${LANGUAGE_NAME[language!]} of this repository.`
    return language === 'js' && this.pageMissed ? AWAY : null
  }

  view(): FileView[] {
    return [...this.files.values()].map((file): FileView => {
      const { path, status: change, language } = file.change
      const common = { path, change, hunks: file.hunks, runtimes: [...(this.runtimes.get(path) ?? [])], why: null }
      if (!language) return { ...common, hunks: [], status: 'unsupported', lines: new Map() }
      const blank = (state: LineState) => new Map(file.changed.map((n) => [n, { state, recent: false, error: null }] as const))
      if (!file.analysis) return { ...common, status: 'unparsed', lines: blank('neutral') }

      const loaded = this.versions.has(path)
      const why = this.doubt(file)
      const { regions } = file.analysis
      const { at } = this.judge(file)
      const recent = this.epoch > 1 ? this.judge(file, this.epoch) : null
      const settle = (id: number, line: number): RegionState => {
        const kind = regions[id]!.kind
        const state = at(id, line)
        if (state === 'none' && kind !== 'field') return why ? 'unsure' : 'never'
        return state === 'never' && why ? 'unsure' : state
      }
      const errors = new Map((this.errors.get(path) ?? []).filter((e) => e.hash === file.hash).map((e) => [e.line, e.message]))
      const lines = new Map(file.changed.map((n) => {
        const owners = file.analysis!.lines[n - 1] ?? []
        const now = recent && lineState(file.analysis!, owners, n, recent.at)
        return [n, { state: lineState(file.analysis!, owners, n, settle), recent: now === 'ran' || now === 'partial' || (now === 'unsure' && owners.some((o) => recent!.at(o, n) === 'ran')), error: errors.get(n) ?? null }] as const
      }))
      const status: FileStatus = loaded ? (why ? 'unclear' : 'tracked') : !why ? 'not-loaded' : this.doubts.has(path) ? 'unclear' : 'unknown'
      return { ...common, status, why, lines }
    })
  }
}
