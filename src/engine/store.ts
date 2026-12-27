import type { AgentNote, Analysis, Control, HitRecord, Language, LineState, Mark, Region, Runtime, ScriptRecord, TakenRecord, ThrowRecord, UnclearRecord } from '../types.ts'
import { hashText, normalizeText } from '../text.ts'
import { isBefore, watchRanges } from '../analyze/lookup.ts'
import type { Message } from '../run/channel.ts'
import type { ChangedFile } from '../git/watch.ts'
import { alignLines, changedLines, diffHunks, type Hunk } from './lines.ts'
import { fromKept, toKept, type Kept } from './memory.ts'
import { judgeRegions, lineState, linkMarks, homeOf, isBlurred, missingParts, scopeAround, scopeOf, withinParts, type Judgement, type Links, type RegionState } from './judge.ts'

export type Analyzer = (file: string, text: string, language: Language) => Analysis | null
/** Why there is no analysis, when that is not the fault of the text. */
export type Trouble = (file: string, text: string, language: Language) => string | null

/** One exact text of a file that was seen running. */
interface Version { readonly hash: string; readonly text: string; readonly analysis: Analysis; /** By their markers. */ readonly builds: Map<string, Build> }
/**
 * One way in which a version was compiled. The server and the browser may run different builds of a file, and
 * a line that one of them cannot follow must not count as never only because it stayed silent in the other.
 */
interface Build { readonly marks: readonly Mark[]; readonly epochs: readonly Set<number>[]; readonly taken: boolean[]; /** Markers that cannot be relied on. */ readonly blurred: Set<number>; readonly links: Links; /** Processes that loaded it, or the browser. */ readonly origins: Set<string>; readonly since: number }
const originOf = (script: string): string => /^(node-\d+|web)/.exec(script)?.[0] ?? script
interface Tracked { readonly change: ChangedFile; readonly hash: string; readonly hunks: readonly Hunk[]; readonly changed: readonly number[]; readonly analysis: Analysis | null; /** When this text was first seen. */ readonly since: number }

/** unclear: it ran, but in a way that could not be followed. unknown: nobody can say whether it ran. */
export type FileStatus = 'tracked' | 'not-loaded' | 'unclear' | 'unknown' | 'unsupported' | 'unparsed'
export interface LineView { readonly state: LineState; /** Ran after the last mark. */ readonly recent: boolean; /** And never before that. */ readonly first: boolean; /** Uncaught error from this line. */ readonly error: string | null; /** Not reached in this run, but in an earlier one. */ readonly before: boolean; /** It ran, but perhaps not all sides of its conditions. */ readonly blurred: boolean; /** Columns that never ran, in a line that ran only in part. */ readonly missing: readonly (readonly [number, number])[]; /** Why this line cannot be judged. */ readonly why: string | null }
export interface FileView {
  readonly path: string
  readonly change: ChangedFile['status']
  readonly status: FileStatus
  /** Why some lines cannot be judged. */
  readonly why: string | null
  readonly runtimes: readonly Runtime[]
  /** It was loaded, but edited since then, and the new text did not run yet. */
  readonly isOld: boolean
  /** All lines of the file. */
  readonly source: readonly string[]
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
/** Several looks at the same text. What one of them saw running did run. */
function combine(analysis: Analysis, results: readonly Judgement[]): Judgement {
  if (!results.length) return EMPTY
  const pick = (states: readonly RegionState[]): RegionState => (['ran', 'spare', 'unsure', 'never'] as const).find((s) => states.includes(s)) ?? 'none'
  return { regions: analysis.regions.map((_, i) => pick(results.map((r) => r.regions[i] ?? 'none'))), at: (id, line) => pick(results.map((r) => r.at(id, line))) }
}
/** A hit may arrive a little before the script it belongs to. After this time the script counts as lost. */
const LOST_MS = 3000
/** Servers and pages that load an edited file by themselves do so within this time. */
const SETTLE_MS = 3000
const EARLIER = 'From an earlier run: '
export const AWAY = 'It may have run in a browser that ranyet does not follow.'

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
  private readonly errors = new Map<string, { hash: string; line: number; message: string; epoch: number }[]>()
  private readonly alignments = new Map<string, Map<number, number>>()
  private readonly active = new Set<Language>()
  private readonly blind = new Map<Language, string>()
  /** Why pages of the app may run unseen, or null when they are followed. */
  pageMissed: string | null = null
  private cached: Control | null = null
  epoch = 1
  /** What ran in earlier runs. */
  private kept: Readonly<Record<string, Kept>> = {}
  /** There is no command: only what earlier runs found out is asked for. */
  isRecall = false

  constructor(private readonly root: string, private readonly cwd: string, private readonly analyze: Analyzer, private readonly trouble: Trouble = () => null) {}

  /** Returns true when anything visible changed. */
  update(changes: readonly ChangedFile[]): boolean {
    let dirty = changes.length !== this.files.size
    const next = new Map<string, Tracked>()
    for (const change of changes) {
      const hash = hashText(change.text)
      const old = this.files.get(change.path)
      if (old && old.hash === hash && old.change.status === change.status && String(old.change.twins) === String(change.twins) && old.change.disk === change.disk && old.change.skipped === change.skipped) { next.set(change.path, old); continue }
      dirty = true
      this.texts.set(change.path, (this.texts.get(change.path) ?? new Set([hashText(change.baseText)])).add(hash))
      const hunks = change.language ? diffHunks(change.baseText, change.text) : []
      if (change.disk !== undefined) this.texts.get(change.path)!.add(hashText(change.disk))
      next.set(change.path, { change, hash, hunks, changed: changedLines(hunks), analysis: change.language ? this.analyze(change.path, change.text, change.language) : null, since: Date.now() })
    }
    // After a commit a file leaves the diff. What ran in it is still worth knowing, for example for the whole branch.
    for (const [path, file] of this.files) if (!next.has(path)) this.keepFile(path, file)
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
    else if (message.t === 'blur') for (const m of message.marks) this.scripts.get(message.script)?.blurred.add(m)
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
    const build = version.builds.get(key) ?? { marks, epochs: marks.map(() => new Set<number>()), taken: marks.map(() => false), blurred: new Set<number>(), links: linkMarks(version.analysis, marks), origins: new Set<string>(), since: Date.now() }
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
    return [...this.files.values()].some((f) => Date.now() - f.since < SETTLE_MS + 1500) || [...this.early.values()].some((e) => isRecent(e.since)) || [...this.versions.values()].some((all) => [...all.values()].some((v) => [...v.builds.values()].some((b) => isRecent(b.since) && isSilent(b))))
  }
  private hasLost(): boolean { return [...this.early.values()].some((e) => this.isOver || Date.now() - e.since > LOST_MS) }

  private addThrow({ file, line, message, epoch }: ThrowRecord): void {
    const hash = this.files.get(file)?.hash
    if (hash) this.errors.set(file, [...(this.errors.get(file) ?? []).filter((e) => e.line !== line), { hash, line, message, epoch }])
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

  /** Verdicts for the current text, with results of older versions for code that did not change. `counts`: which epochs to look at. */
  private judge(file: Tracked, counts?: (epoch: number) => boolean): Judgement {
    const analysis = file.analysis!
    const results = [...(this.versions.get(file.change.path)?.values() ?? [])].flatMap((v) => builtAndUsed(v).map((b): Judgement => {
      const judged = !counts && this.isDead(b) ? unproven(v.analysis) : judgeRegions({ analysis: v.analysis, links: b.links, marks: b.marks, taken: b.taken, blurred: b.blurred, hit: b.epochs.map((e) => (counts ? [...e].some(counts) : e.size > 0)) })
      const own = withinParts(v.analysis, b.marks, judged)
      return v.hash === file.hash ? own : this.carry(v, own, file)
    }))
    return combine(analysis, results)
  }

  recall(files: Readonly<Record<string, Kept>>): void { this.kept = files; this.toSave = files; this.recalled.clear() }
  private readonly recalled = new Map<string, { readonly hash: string; readonly judged: Judgement | null }>()
  /** Results of earlier runs for the current text. */
  private remembered(file: Tracked): Judgement | null {
    const { path, language } = file.change
    const kept = Object.hasOwn(this.kept, path) ? this.kept[path]! : null
    if (!kept || !file.analysis || !language) return null
    const known = this.recalled.get(path)
    if (known?.hash === file.hash) return known.judged
    const text = normalizeText(kept.text)
    const analysis = this.analyze(path, text, language)
    const judged = analysis && this.carry({ hash: hashText(text), text, analysis, builds: new Map() }, fromKept(analysis, kept.ran), file)
    this.recalled.set(path, { hash: file.hash, judged })
    return judged
  }

  /** Why one line cannot be judged although the file was followed. */
  private reasonFor(file: Tracked, owners: readonly number[], line: number, at: Judgement['at']): string {
    const { regions } = file.analysis!
    if (owners.some((id) => regions[id]!.type === 'body' && at(id, line) === 'unsure')) return 'This version of Python does not tell whether the part behind the colon ran. Put it on a line of its own.'
    return file.change.language === 'python' ? 'Python did not report on this line.' : 'The build tool left nothing of this line that could be followed.'
  }

  /** Whether code of the diff ran, or may have run. */
  get hasSeen(): boolean { return this.versions.size + this.doubts.size + this.blind.size > 0 }
  /** What is worth keeping for the next run, together with what is still known about files that are not in the diff now. */
  toKeep(): Readonly<Record<string, Kept>> {
    for (const [path, file] of this.files) this.keepFile(path, file)
    return this.toSave
  }
  /** What the next run will get: what is known about every file that was in the diff, and what this run got itself. */
  private toSave: Readonly<Record<string, Kept>> = {}
  private keepFile(path: string, file: Tracked): void {
    const { analysis, change: { language, text }, hash } = file
    if (!analysis || !language) return
    const ran = toKept(analysis, combine(analysis, [this.judge(file), this.remembered(file)].filter((j) => j !== null)))
    // That a command ran no code of a language is no reason to doubt a later one.
    const now = this.doubtNow(file)
    const why = now && now !== this.inactive(language) ? now : this.earlierDoubt(file)?.why
    const doubt = why ? { why } : undefined
    const { [path]: _, ...others } = this.toSave
    this.toSave = Object.keys(ran).length || doubt ? { ...others, [path]: { text, ran, at: Date.now(), ...(doubt ? { doubt } : {}) } } : others
  }

  /**
   * A region keeps its result when its own lines are the same, everything around it that decides whether it runs
   * is the same, and no new way out stands in front of it. Everything else starts from scratch: it is better to
   * ask for one more try than to call code tried that runs under another condition now.
   */
  private carry(v: Version, judged: Judgement, file: Tracked): Judgement {
    const lines = this.align(v, file)
    const now = file.analysis!.regions
    const kept = (from: number, to: number): number | null => {
      const first = lines.get(from)
      if (first === undefined) return null
      for (let l = from; l <= to; l++) if (lines.get(l) !== first + l - from) return null
      return first
    }
    // What is inside an `if` or a loop is judged on its own, so only the part before it must be the same.
    const last = (r: Region) => r.head ?? r.end.line
    const keyOf = (r: Region, shift: number) => `${r.kind}:${r.type}:${r.guard}:${r.path}:${r.start.line + shift}:${r.start.col}:${last(r) + shift}:${r.head === undefined ? r.end.col : ''}`
    const byKey = new Map(now.map((r) => [keyOf(r, 0), r.id]))
    const from = new Map<number, { id: number; shift: number }>()
    for (const r of v.analysis.regions) {
      const first = kept(r.start.line, last(r))
      const id = first === null ? undefined : byKey.get(keyOf(r, first - r.start.line))
      if (id !== undefined) from.set(id, { id: r.id, shift: first! - r.start.line })
    }
    // A new or changed way out keeps what follows it from running, also the functions that are made there.
    const doors = now.filter((r) => r.exits && !from.has(r.id)).map((r) => ({ at: r.start, scope: scopeOf(now, r.id), home: homeOf(now, r) }))
    const isIn = (r: Region, home: number | null): boolean => { for (let p = r.parent; home !== null && p !== home; p = now[p]!.parent) if (p === null) return false; return true }
    const isBehind = (r: Region): boolean => {
      for (let scope = scopeOf(now, r.id); ; scope = scopeAround(now, scope)) {
        if (doors.some((d) => d.scope === scope && isBefore(d.at, r.start) && isIn(r, d.home))) return true
        if (scope === null) return false
      }
    }
    if (doors.length) for (const id of [...from.keys()]) if (isBehind(now[id]!)) from.delete(id)
    return {
      regions: now.map((_, i) => { const old = from.get(i); return old ? judged.regions[old.id]! : 'none' }),
      at: (id, line) => { const old = from.get(id); return old ? judged.at(old.id, line - old.shift) : 'none' },
    }
  }

  /** Why silence about this file does not prove that it never ran, or null when it does. */
  private doubt(file: Tracked): string | null { return this.isRecall ? null : this.doubtNow(file) }
  /**
   * What an earlier run could not follow. Silence of a later one is no answer to that, only following the file is.
   * It is about the lines of that time: what was written since then did not run in it.
   */
  private earlierDoubt(file: Tracked): { readonly why: string; readonly lines: ReadonlySet<number> } | null {
    const { path } = file.change
    const kept = Object.hasOwn(this.kept, path) ? this.kept[path]! : null
    if (!kept?.doubt || this.versions.has(path)) return null
    const text = normalizeText(kept.text)
    return { why: this.isRecall ? kept.doubt.why : EARLIER + kept.doubt.why.replace(EARLIER, ''), lines: new Set(hashText(text) === file.hash ? file.changed : alignLines(text, file.change.text).values()) }
  }
  private inactive(language: Language): string { return `ranyet could not look inside this command, or it ran no ${LANGUAGE_NAME[language]} of this repository.` }
  private doubtNow(file: Tracked): string | null {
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
    if (versions.length) return language === 'js' && this.pageMissed && !this.runtimes.get(path)?.has('browser') && /\.([jt]sx|vue|svelte)$/.test(path) ? this.pageMissed : null
    if (language === 'js' && this.pageMissed && this.pageMissed !== AWAY) return this.pageMissed
    if (!this.active.has(language!)) return this.inactive(language!)
    return language === 'js' ? this.pageMissed : null
  }

  view(): FileView[] {
    return [...this.files.values()].map((file): FileView => {
      const { path, status: change, language } = file.change
      const common = { path, change, hunks: file.hunks, runtimes: [...(this.runtimes.get(path) ?? [])], why: null, isOld: false, source: file.change.text.split('\n') }
      if (!language) return { ...common, hunks: [], status: 'unsupported', lines: new Map(), why: file.change.skipped ?? null }
      const blank = (state: LineState) => new Map(file.changed.map((n) => [n, { state, recent: false, first: false, error: null, before: false, blurred: false, missing: [], why: null }] as const))
      if (!file.analysis) return { ...common, status: 'unparsed', why: this.trouble(path, file.change.text, language), lines: blank('neutral') }

      const loaded = this.versions.has(path) || (this.isRecall && Object.keys(this.kept[path]?.ran ?? {}).length > 0)
      const doubt = this.doubt(file)
      const past = doubt ? null : this.earlierDoubt(file)
      const whyAt = (line: number) => doubt ?? (past?.lines.has(line) ? past.why : null)
      const { regions } = file.analysis
      const now = this.judge(file)
      const earlier = this.remembered(file)
      const all = earlier ? combine(file.analysis, [now, earlier]) : now
      const recent = this.epoch > 1 ? this.judge(file, (e) => e === this.epoch) : null
      const old = recent ? combine(file.analysis, [this.judge(file, (e) => e < this.epoch), ...(earlier ? [earlier] : [])]) : null
      const settle = ({ at }: Judgement) => (id: number, line: number): RegionState => {
        const kind = regions[id]!.kind
        const state = at(id, line)
        if (state === 'none' && kind !== 'field') return whyAt(line) ? 'unsure' : 'never'
        return state === 'never' && whyAt(line) ? 'unsure' : state
      }
      // After the lights were cleared, an old error is no news.
      const errors = new Map((this.errors.get(path) ?? []).filter((e) => e.hash === file.hash && (this.epoch === 1 || e.epoch === this.epoch)).map((e) => [e.line, e.message]))
      const lines = new Map(file.changed.map((n) => {
        const owners = file.analysis!.lines[n - 1] ?? []
        /** Whether these results alone show that the line ran, if only in part. */
        const reached = (j: Judgement | null) => {
          const s = j && lineState(file.analysis!, owners, n, j.at)
          return s === 'ran' || s === 'partial' || (s === 'unsure' && owners.some((o) => j!.at(o, n) === 'ran'))
        }
        const isRecent = reached(recent)
        const state = lineState(file.analysis!, owners, n, settle(all))
        return [n, {
          state, recent: isRecent, first: isRecent && !reached(old), error: errors.get(n) ?? null,
          missing: state === 'partial' ? missingParts(file.analysis!, owners, n, settle(all)) : [], why: state === 'unsure' ? whyAt(n) ?? this.reasonFor(file, owners, n, settle(all)) : null,
          blurred: (state === 'ran' || state === 'partial') && isBlurred(file.analysis!, owners, n, settle(all)),
          before: !this.isRecall && earlier !== null && (state === 'ran' || state === 'partial') && lineState(file.analysis!, owners, n, settle(now)) !== state,
        }] as const
      }))
      const why = doubt ?? (past && [...lines.values()].some((l) => l.why === past.why) ? past.why : null)
      const status: FileStatus = loaded ? (why ? 'unclear' : 'tracked') : !why ? 'not-loaded' : this.doubts.has(path) ? 'unclear' : 'unknown'
      const isOld = loaded && !why && !this.isRecall && !this.versions.get(path)!.has(file.hash) && Date.now() - file.since > SETTLE_MS && [...lines.values()].some((l) => l.state === 'never')
      return { ...common, status, why, lines, isOld }
    })
  }
}
