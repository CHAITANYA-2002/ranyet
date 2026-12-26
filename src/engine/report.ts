import type { LineState } from '../types.ts'
import type { FileStatus, FileView } from './store.ts'

export interface Counts { readonly ran: number; readonly partial: number; readonly never: number; readonly unsure: number }
export interface Row { readonly k: 'context' | 'add' | 'del'; readonly o: number | null; readonly n: number | null; readonly t: string; readonly s?: LineState; readonly r?: true; readonly e?: string }
export interface FileReport {
  readonly path: string; readonly change: string; readonly status: FileStatus; readonly why: string | null; readonly runtimes: readonly string[]
  readonly counts: Counts; readonly hunks: readonly { readonly header: string; readonly rows: readonly Row[] }[]
}
export interface Report {
  readonly version: 1; readonly root: string; readonly repo: string; readonly command: string; readonly base: string
  readonly epoch: number; readonly running: boolean; readonly time: string
  readonly counts: Counts; readonly files: readonly FileReport[]
}
export interface Block { readonly file: string; readonly start: number; readonly end: number; readonly text: readonly string[] }

const count = (states: readonly LineState[]): Counts => ({
  ran: states.filter((s) => s === 'ran').length, partial: states.filter((s) => s === 'partial').length,
  never: states.filter((s) => s === 'never').length, unsure: states.filter((s) => s === 'unsure').length,
})
export const total = (c: Counts): number => c.ran + c.partial + c.never + c.unsure

const ORDER: Record<FileStatus, number> = { tracked: 0, 'not-loaded': 0, unclear: 0, unknown: 0, unparsed: 1, unsupported: 2 }

export function buildReport(views: readonly FileView[], about: Omit<Report, 'version' | 'counts' | 'files'>): Report {
  const files = views.map((v): FileReport => ({
    path: v.path, change: v.change, status: v.status, why: v.why, runtimes: v.runtimes, counts: count([...v.lines.values()].map((l) => l.state)),
    hunks: v.hunks.map((h) => ({
      header: h.header,
      rows: h.lines.map((l): Row => {
        const view = l.kind === 'add' ? v.lines.get(l.newLine!) : undefined
        return {
          k: l.kind, o: l.oldLine, n: l.newLine, t: l.text,
          ...(view && view.state !== 'neutral' ? { s: view.state } : {}), ...(view?.recent ? { r: true as const } : {}), ...(view?.error ? { e: view.error } : {}),
        }
      }),
    })),
  })).sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.path.localeCompare(b.path))
  const sum = (key: keyof Counts) => files.reduce((n, f) => n + f.counts[key], 0)
  return { version: 1, ...about, counts: { ran: sum('ran'), partial: sum('partial'), never: sum('never'), unsure: sum('unsure') }, files }
}

/** Runs of added lines that never ran. Braces and comments between them do not split a block. */
export function neverBlocks(report: Report): Block[] {
  return report.files.flatMap((file) => file.hunks.flatMap((hunk) => {
    const blocks: Block[] = []
    let block: Block | null = null
    let pending: string[] = []
    const close = () => { if (block) blocks.push(block); block = null; pending = [] }
    for (const row of hunk.rows) {
      if (row.k === 'del') continue
      if (row.s === 'never') {
        const before: Block = block ?? { file: file.path, start: row.n!, end: row.n!, text: [] }
        block = { ...before, end: row.n!, text: [...before.text, ...pending, row.t] }
        pending = []
      } else if (row.k === 'add' && !row.s && block) pending.push(row.t)
      else close()
    }
    close()
    return blocks
  }))
}

/** Plain text that a person, a pull request or a coding agent can use directly. */
export function neverText(report: Report): string {
  const blocks = neverBlocks(report)
  if (!blocks.length) return 'Every changed line that can run has run.'
  const { counts } = report
  const list = blocks.map((b) => `${b.file}:${b.start}${b.end > b.start ? `-${b.end}` : ''}\n${b.text.map((t) => `    ${t}`).join('\n')}`).join('\n\n')
  return `${counts.never} of ${total(counts)} changed lines never ran while using the app:\n\n${list}\n`
}
