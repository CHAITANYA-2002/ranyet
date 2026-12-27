import type { LineState } from '../types.ts'
import type { FileStatus, FileView } from './store.ts'

export interface Counts { readonly ran: number; readonly partial: number; readonly never: number; readonly unsure: number }
export interface Row {
  readonly k: 'context' | 'add' | 'del'; readonly o: number | null; readonly n: number | null; readonly t: string; readonly s?: LineState
  /** Ran after the lights were cleared. 1: for the first time ever, 2: again. */
  readonly r?: 1 | 2
  /** Uncaught error from this line. */
  readonly e?: string
  /** Not reached in this run, but in an earlier one. */
  readonly b?: true
  /** It ran, but this Python does not tell which sides of its conditions did. */
  readonly u?: true
  /** Columns that never ran, in a line that ran only in part. */
  readonly p?: readonly (readonly [number, number])[]
  /** Why nobody can tell, when the reason is not the same for the whole file. */
  readonly w?: string
}
export interface FileReport {
  readonly path: string; readonly change: string; readonly status: FileStatus; readonly why: string | null; readonly runtimes: readonly string[]
  /** Edited after it was loaded, and not loaded again since. */
  readonly old?: true
  readonly counts: Counts; readonly hunks: readonly { readonly header: string; readonly rows: readonly Row[] }[]
}
export interface Report {
  readonly version: 1; readonly root: string; readonly repo: string; readonly command: string; readonly base: string
  /** Short name of the commit that the files are compared with. */
  readonly commit: string | null
  /** Commits were made after the start, so `base` is no longer the last one. */
  readonly moved: boolean
  /** False in a folder without git, where every line counts. */
  readonly repository: boolean
  readonly epoch: number; readonly running: boolean; readonly time: string
  readonly counts: Counts
  /** Lines that count as reached because of an earlier run. */
  readonly before: number
  /** Number of earlier runs that are remembered. */
  readonly runs: number
  /** Files that this run did not use, left out because there is no repository that tells what is new. */
  readonly unused: number
  readonly files: readonly FileReport[]
}
/** Lines that never ran and stand together. `inside`: the line that decides about them, such as an `if`. */
export interface Block { readonly file: string; readonly start: number; readonly end: number; readonly text: readonly string[]; readonly inside: { readonly line: number; readonly text: string } | null }
/** A line that ran only in part, with the parts that never ran. */
export interface Half { readonly file: string; readonly line: number; readonly text: string; readonly never: readonly string[] }

const count = (states: readonly LineState[]): Counts => ({
  ran: states.filter((s) => s === 'ran').length, partial: states.filter((s) => s === 'partial').length,
  never: states.filter((s) => s === 'never').length, unsure: states.filter((s) => s === 'unsure').length,
})
export const total = (c: Counts): number => c.ran + c.partial + c.never + c.unsure

const ORDER: Record<FileStatus, number> = { tracked: 0, 'not-loaded': 0, unclear: 0, unknown: 0, unparsed: 0, unsupported: 2 }

/** `sources` of files stay here: the report itself holds only the lines around changes. */
const sources = new WeakMap<Report, ReadonlyMap<string, readonly string[]>>()

export function buildReport(views: readonly FileView[], about: Omit<Report, 'version' | 'counts' | 'before' | 'files'>): Report {
  const files = views.map((v): FileReport => ({
    path: v.path, change: v.change, status: v.status, why: v.why, runtimes: v.runtimes, ...(v.isOld ? { old: true as const } : {}), counts: count([...v.lines.values()].map((l) => l.state)),
    hunks: v.hunks.map((h) => ({
      header: h.header,
      rows: h.lines.map((l): Row => {
        const view = l.kind === 'add' ? v.lines.get(l.newLine!) : undefined
        return {
          k: l.kind, o: l.oldLine, n: l.newLine, t: l.text,
          ...(view && view.state !== 'neutral' ? { s: view.state } : {}), ...(view?.recent ? { r: view.first ? 1 as const : 2 as const } : {}), ...(view?.error ? { e: view.error } : {}),
          ...(view?.before ? { b: true as const } : {}), ...(view?.blurred ? { u: true as const } : {}),
          ...(view?.missing.length ? { p: view.missing.map(([from, to]) => [Math.max(from, l.text.search(/\S|$/)), Math.min(to, l.text.trimEnd().length)] as const) } : {}),
          ...(view?.why && view.why !== v.why ? { w: view.why } : {}),
        }
      }),
    })),
  })).sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.path.localeCompare(b.path))
  const sum = (key: keyof Counts) => files.reduce((n, f) => n + f.counts[key], 0)
  const report: Report = {
    version: 1, ...about, counts: { ran: sum('ran'), partial: sum('partial'), never: sum('never'), unsure: sum('unsure') },
    before: files.flatMap((f) => f.hunks).flatMap((h) => h.rows).filter((r) => r.b).length, files,
  }
  sources.set(report, new Map(views.map((v) => [v.path, v.source])))
  return report
}

const indent = (row: string): number => row.search(/\S/)
/** The nearest line above that is indented less, which decides whether a line runs. */
function insideOf(rows: readonly (string | undefined)[], line: number): Block['inside'] {
  const own = indent(rows[line - 1] ?? '')
  for (let i = line - 2; own > 0 && i >= 0 && rows[i] !== undefined; i--) if (indent(rows[i]!) >= 0 && indent(rows[i]!) < own) return { line: i + 1, text: rows[i]! }
  return null
}

/** Runs of added lines that never ran. Braces and comments between them do not split a block. */
export function neverBlocks(report: Report): Block[] {
  const known = sources.get(report)
  return report.files.flatMap((file) => file.hunks.flatMap((hunk) => {
    // A saved report has no whole files, but the lines around a change are often enough.
    const rows = known?.get(file.path) ?? hunk.rows.reduce<string[]>((all, r) => { if (r.n !== null) all[r.n - 1] = r.t; return all }, [])
    const blocks: Block[] = []
    let block: Block | null = null
    let pending: string[] = []
    const close = () => { if (block) blocks.push(block); block = null; pending = [] }
    for (const row of hunk.rows) {
      if (row.k === 'del') continue
      if (row.s === 'never') {
        const inside = insideOf(rows, row.n!)
        // The next function is another place, also when nothing but its head lies between.
        if (block && inside && inside.line > (block as Block).end && indent(inside.text) < indent((block as Block).text[0]!)) close()
        const before: Block = block ?? { file: file.path, start: row.n!, end: row.n!, text: [], inside }
        block = { ...before, end: row.n!, text: [...before.text, ...pending, row.t] }
        pending = []
      } else if (row.k === 'add' && !row.s && block) pending.push(row.t)
      else close()
    }
    close()
    return blocks
  }))
}

export const halfLines = (report: Report): Half[] => report.files.flatMap((file) => file.hunks.flatMap((h) => h.rows.flatMap((row): Half[] =>
  (row.s === 'partial' ? [{ file: file.path, line: row.n!, text: row.t, never: (row.p ?? []).map(([from, to]) => row.t.slice(from, to)).filter(Boolean) }] : []))))

const lines = (n: number, report: Report): string => `${n}${report.repository ? ' changed' : ''} line${n === 1 ? '' : 's'}`

/** The result in one sentence. It never says "all ran" when something is left. */
export function headline(report: Report): string {
  const { ran, partial, never, unsure } = report.counts
  const all = total(report.counts)
  const unread = unreadFiles(report).length
  const more = unread ? `${unread === 1 ? 'one file' : `${unread} files`} could not be read` : ''
  const [first, ...rest] = [never && `${never} of ${lines(all, report)} never ran`, partial && (never ? `${partial} ran only in part` : `${partial} of ${lines(all, report)} ran only in part`),
    unsure && (never || partial ? `${unsure} could not be followed` : `${unsure} of ${lines(all, report)} could not be followed, the rest ran`)].filter(Boolean)
  if (!all) return more ? `${more[0]!.toUpperCase()}${more.slice(1)}.` : 'Nothing in the changes can run.'
  if (unsure === all) return `Cannot tell whether ${all === 1 ? `the ${report.repository ? 'changed ' : ''}line` : `the ${lines(all, report)}`} ran.`
  if (ran === all && more) return `${lines(all, report)} ran, ${more}.`
  // Lines of other languages are not in the count, so "all" would say too much.
  if (ran === all) return all === 1 ? `The ${report.repository ? 'changed ' : ''}line ran.` : `All ${lines(all, report)}${skippedCode(report).length ? ' that ranyet can follow' : ''} ran.`
  return `${[first, ...rest, more].filter(Boolean).join(', ')}.`
}

/** Files that no parser could read, most likely halfway through an edit. `why` names any other reason. */
export const unreadFiles = (report: Report): Skipped[] => report.files.filter((f) => f.status === 'unparsed').map(({ path, why }) => ({ path, why }))
export interface Skipped { readonly path: string; readonly why: string | null }
export interface Thrown { readonly file: string; readonly line: number; readonly message: string }
export const errorsIn = (report: Report): Thrown[] => report.files.flatMap((f) => f.hunks.flatMap((h) => h.rows.flatMap((r) => (r.e ? [{ file: f.path, line: r.n!, message: r.e }] : []))))

/** Files with code in a language that ranyet does not follow. Their silence must not look like good news. */
export const skippedCode = (report: Report): Skipped[] => report.files.filter((f) => f.status === 'unsupported' && (f.why || CODE.test(f.path))).map(({ path, why }) => ({ path, why }))
const CODE = /\.(astro|bat|c|cc|clj|cljs|coffee|cpp|cs|cshtml|cxx|dart|ejs|erb|erl|ex|exs|fs|go|groovy|h|hbs|hpp|hs|ipynb|java|jl|kt|kts|lua|m|mm|php|pl|ps1|pug|r|rb|rs|scala|sh|sql|swift|tpl|twig|vb|zig)$/i

/** Plain text that a person, a pull request or a coding agent can use directly. */
export function neverText(report: Report): string {
  const [blocks, halves] = [neverBlocks(report), halfLines(report)]
  if (!blocks.length && !halves.length) return headline(report)
  const list = blocks.map((b) => `${b.file}:${b.start}${b.end > b.start ? `-${b.end}` : ''}\n${b.text.map((t) => `    ${t}`).join('\n')}`)
  const half = halves.map((h) => [`${h.file}:${h.line}  only in part`, `    ${h.text.trim()}`, ...h.never.map((n) => `    this part never ran: ${n}`)].join('\n'))
  return `${headline(report)}\n\n${[...list, ...half].join('\n\n')}\n`
}
