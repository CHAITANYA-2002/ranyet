import type { Analysis, LineState, Mark, Pos, Region } from '../types.ts'
import { innermost, isBefore } from '../analyze/lookup.ts'

/** spare: a default value that was not needed, although its function ran. */
export type RegionState = 'ran' | 'never' | 'spare' | 'unsure' | 'none'

/** Which region each marker speaks for. Works once per version of a file, whatever is hit later. */
export interface Links {
  readonly region: readonly (number | null)[]
  readonly line: readonly number[]
  /** Regions with some code in what really ran. Build tools remove statements that they think are useless. */
  readonly present: ReadonlySet<number>
}

const SAME_WORK: Readonly<Record<string, RegExp>> = {
  arrow: /^ReturnStatement$/,
  TSEnumDeclaration: /^(VariableDeclaration|ExpressionStatement)$/,
  TSExportAssignment: /^ExpressionStatement$/,
  ExportDefaultDeclaration: /^(VariableDeclaration|ExpressionStatement)$/,
  VariableDeclaration: /^ExpressionStatement$/,
}

/**
 * Python reports lines. A line speaks for a side of a condition only when every word on it belongs to that side:
 * the last line of a long comprehension also holds its `for`, which runs without any result.
 */
function lineOwner({ regions, lines }: Analysis, line: number, found: Region | null): number | null {
  const owners = lines[line - 1] ?? []
  const above = (id: number | null): number[] => (id === null ? [] : [...above(regions[id]!.parent), id])
  const [first, ...rest] = owners.map(above)
  const shared = first?.filter((id) => rest.every((r) => r.includes(id))).at(-1)
  let r = shared === undefined ? found : regions[shared]!
  // On the line of its header, a body never speaks through the line: `def f(): return 1` also runs when nobody calls it.
  while (r && ((shared === undefined && r.soft) || (r.kind === 'inline' && (shared === undefined || r.start.line === line)))) r = r.parent === null ? null : regions[r.parent]!
  return r && r.kind !== 'none' ? r.id : null
}

export function linkMarks(analysis: Analysis, marks: readonly Mark[]): Links {
  const { regions } = analysis
  const find = innermost(regions)
  const home = (r: Region | null): number | null => { while (r && r.kind !== 'statement') r = r.kind === 'none' || r.parent === null ? null : regions[r.parent]!; return r?.id ?? null }
  const byCode = new Map(regions.filter((r) => r.code).map((r) => [`${r.code}:${r.codeLine ?? r.start.line}`, r.id]))
  const line = marks.map((m) => m.at[0]?.line ?? 0)
  const found = marks.map((m): number | null => {
    if (m.mark === 'code') return byCode.get(`${m.type}:${m.at[0]!.line}`) ?? null
    // Merged code can point to several statements at once. Then it proves none of them.
    if (m.at.length > 1 && new Set(m.at.flatMap((at) => home(find(at)) ?? [])).size > 1) return null
    for (const at of m.at) {
      let r = find(at)
      if (m.mark === 'line') return lineOwner(analysis, at.line, r)
      // Two sides of nested conditions can begin at the same place, and then only their ends differ.
      const isIt = (x: Region) => x.type === m.type && (!at.end || (x.end.line === at.end.line && x.end.col === at.end.col))
      while (r && (r.soft || r.kind === 'inline') && !isIt(r) && r.parent !== null && regions[r.parent]!.start.line === r.start.line && regions[r.parent]!.start.col === r.start.col) r = regions[r.parent]!
      if (at.end && r && !isIt(r)) continue
      if (!r || r.kind === 'none') continue
      const starts = r.start.line === at.line && r.start.col === at.col
      const sameType = r.type === m.type || SAME_WORK[r.type]?.test(m.type)
      if ((starts || at.same) && sameType && r.guard === m.guard) return r.id
    }
    return null
  })
  // Minifiers merge statements. The surroundings must then agree as well, or the marker counts for nothing.
  const isAround = (outer: number, inner: number): boolean => { for (let r = regions[inner]!.parent; r !== null; r = regions[r]!.parent) if (r === outer) return true; return false }
  const region = [...found]
  const present = new Set<number>()
  for (const m of marks) for (const at of m.at) for (let r = find(at); r && !present.has(r.id); r = r.parent === null ? null : regions[r.parent]!) present.add(r.id)
  marks.forEach((m, i) => {
    const [own, around] = [region[i], m.inside === undefined ? null : region[m.inside]]
    if (own != null && around != null && !isAround(around, own)) region[i] = null
  })
  return { region, line, present }
}

export interface Seen {
  readonly analysis: Analysis
  readonly links: Links
  readonly marks: readonly Mark[]
  /** Parallel to marks. */
  readonly hit: readonly boolean[]
  /** Parallel to marks: the program read the text around this marker, perhaps to run it somewhere else. */
  readonly taken?: readonly boolean[]
  /** Markers whose silence proves nothing. */
  readonly blurred?: ReadonlySet<number>
}
export interface Judgement {
  readonly regions: readonly RegionState[]
  /** Verdict for one line of a region. Later lines of a statement can fail although it began. */
  readonly at: (region: number, line: number) => RegionState
}

/** The function around a region, or null for the top of the file. */
export function scopeOf(regions: readonly Region[], id: number): number | null {
  for (let r: Region | undefined = regions[id]; r; r = r.parent === null ? undefined : regions[r.parent]) if (r.hoisted || r.kind === 'arrow' || (r.kind === 'none' && r.type === 'BlockStatement' && r.guard === '')) return r.id
  return null
}

/** What a `break` or `continue` leaves: a loop or a case. Null when it leaves more, or when that is not known. */
export function homeOf(regions: readonly Region[], { type, parent }: Region): number | null {
  if (type !== 'BreakStatement' && type !== 'ContinueStatement') return null
  for (let p = parent; p !== null; p = regions[p]!.parent) if (/^(For|ForIn|ForOf|While|DoWhile)Statement$/.test(regions[p]!.type) || (type === 'BreakStatement' && regions[p]!.type === 'SwitchCase')) return p
  return null
}
/** The function around a function. */
export const scopeAround = (regions: readonly Region[], scope: number | null): number | null => { const parent = scope === null ? null : regions[scope]!.parent; return parent === null ? null : scopeOf(regions, parent) }

export function judgeRegions({ analysis, links, marks, hit, taken, blurred }: Seen): Judgement {
  const { regions } = analysis
  // A test runner reads the text of functions that it then runs right here. That is no reason for doubt.
  const alive = new Set(taken?.some(Boolean) ? marks.flatMap((_, i) => (hit[i] && links.region[i] != null ? [scopeOf(regions, links.region[i]!)] : [])) : [])
  const isAway = (i: number, id: number) => !hit[i] && taken?.[i] === true && !alive.has(scopeOf(regions, id))
  const ran = new Set<number>()
  const watched = new Set<number>()
  const finished = new Set<number>()
  /** Regions that would have reported their end. */
  const closable = new Set<number>()
  /** Lines of Python that reported nothing, although it could have. */
  const dark = new Map<number, Set<number>>()
  const isExact = marks.some((m) => m.mark === 'start')
  /** Per region: last line that evaluation surely reached, and lines with a marker that stayed silent. */
  const reached = new Map<number, number>()
  const silent = new Map<number, number[]>()

  /** A nested part ran, so everything around it began and got at least this far. */
  const reach = (from: Region, line: number) => {
    let at = line
    for (let r: Region | undefined = from; r; r = r.hoisted || r.parent === null ? undefined : regions[r.parent]) {
      ran.add(r.id)
      reached.set(r.id, Math.max(reached.get(r.id) ?? 0, at))
      at = Math.max(at, r.start.line)
    }
  }
  marks.forEach((m, i) => {
    const id = links.region[i]
    if (id == null || m.mark === 'quiet' || isAway(i, id) || (!hit[i] && blurred?.has(i))) return
    const line = links.line[i]!
    if (m.mark === 'done') closable.add(id)
    // A silent line inside of a side says nothing about the side as a whole.
    if (m.mark === 'start' || m.mark === 'code' || (m.mark === 'line' && (hit[i] || !regions[id]!.soft))) watched.add(id)
    if (m.mark === 'line' && !hit[i]) dark.set(id, (dark.get(id) ?? new Set()).add(line))
    if (hit[i]) {
      if (m.mark === 'done') finished.add(id)
      reach(regions[id]!, m.mark === 'done' ? regions[id]!.end.line : line)
    } else if (m.mark === 'step' || (m.mark === 'line' && line > regions[id]!.start.line)) silent.set(id, [...(silent.get(id) ?? []), line])
  })
  // Statements of a block run in order: when one ran, those before it ran to their end.
  for (const r of [...regions].reverse()) {
    if (r.next === undefined || !ran.has(r.next) || (watched.has(r.id) && !ran.has(r.id))) continue
    // Python has no types here: it reports lines, and leaves out only what does nothing.
    if (r.type !== '' && !links.present.has(r.id)) continue
    ran.add(r.id)
    finished.add(r.id)
  }

  const children = new Set(regions.flatMap((r) => (r.parent !== null && watched.has(r.id) ? [r.parent] : [])))
  const states: RegionState[] = []
  for (const r of regions) {
    const parent = r.parent === null ? undefined : states[r.parent]
    states.push(((): RegionState => {
      if (r.kind === 'none') {
        if (ran.has(r.id)) return 'none'
        return parent === 'never' || (r.unused && !children.has(r.id) && !links.present.has(r.id)) ? 'never' : 'none'
      }
      if (ran.has(r.id)) return 'ran'
      if (r.type === 'default' && watched.has(r.id) && r.parent !== null && regions[r.parent]!.kind === 'none' && ran.has(r.parent)) return 'spare'
      if (watched.has(r.id) || parent === 'never') return 'never'
      return r.kind === 'field' ? 'none' : 'unsure'
    })())
  }

  const isFinished = (r: Region): boolean => {
    if (finished.has(r.id) || r.whole) return true
    // A part of a statement got to its end when the whole statement did, unless that was in another call.
    if ((r.kind !== 'branch' && r.kind !== 'optional') || r.parent === null || closable.has(r.id) || silent.has(r.id)) return false
    const parent = regions[r.parent]!
    return parent.kind !== 'none' && isFinished(parent)
  }
  const at = (id: number, line: number): RegionState => {
    const r = regions[id]!
    const state = states[id]!
    if (state === 'spare') return line > r.start.line ? 'never' : state
    if (state !== 'ran' || line <= r.start.line) return state
    // Python was asked about this very line, and it stayed silent, whatever happened after it.
    if (line <= (reached.get(id) ?? 0) || isFinished(r)) return !dark.get(id)?.has(line) ? state : isExact ? 'never' : 'unsure'
    return (silent.get(id) ?? []).some((l) => l <= line) ? 'never' : 'unsure'
  }
  return { regions: states, at }
}

/** Columns of the parts of a line that never ran, without those inside of another one. */
export function missingParts({ regions }: Analysis, owners: readonly number[], line: number, at: Judgement['at']): (readonly [number, number])[] {
  const never = new Set(owners.filter((id) => ['never', 'spare'].includes(at(id, line))))
  const isInside = (id: number): boolean => { for (let p = regions[id]!.parent; p !== null; p = regions[p]!.parent) if (never.has(p)) return true; return false }
  return [...never].filter((id) => !isInside(id)).map((id) => regions[id]!).sort((a, b) => a.start.line - b.start.line || a.start.col - b.start.col)
    .map((r) => [r.start.line === line ? r.start.col : 0, r.end.line === line ? r.end.col : WHOLE] as const)
}
const WHOLE = 1_000_000

/** Whether the line ran, but nobody can tell whether all sides of its conditions did. */
export const isBlurred = (analysis: Analysis, owners: readonly number[], line: number, at: Judgement['at']): boolean => owners.some((id) => analysis.regions[id]!.soft === true && at(id, line) === 'unsure')

/** A page is judged script by script: a build that holds only some of its scripts says nothing about the others. */
export function withinParts({ regions, parts }: Analysis, marks: readonly Mark[], judged: Judgement): Judgement {
  if (!parts) return judged
  const partOf = (p: Pos) => parts.findIndex(([from, to]) => !isBefore(p, from) && isBefore(p, to))
  const covered = new Set(marks.flatMap((m) => m.at.map(partOf)))
  const isCovered = regions.map((r) => covered.has(partOf(r.start)))
  return { regions: judged.regions.map((state, i) => (isCovered[i] ? state : 'none')), at: (id, line) => (isCovered[id] ? judged.at(id, line) : 'none') }
}

export function lineState(analysis: Analysis, owners: readonly number[], line: number, at: Judgement['at']): LineState {
  const verdicts = owners.map((id) => ({ kind: analysis.regions[id]!.kind, soft: analysis.regions[id]!.soft, state: at(id, line) })).filter((v) => v.state !== 'none')
  if (!verdicts.length) return 'neutral'
  const has = (s: RegionState) => verdicts.some((v) => v.state === s)
  // What follows a `?.` cannot be watched. On a line that ran anyway, that is not worth a warning.
  const doubt = verdicts.some((v) => v.state === 'unsure' && !((v.kind === 'optional' || v.soft) && has('ran')))
  if (doubt) return 'unsure'
  if (has('spare')) return 'partial'
  if (!has('ran')) return 'never'
  return has('never') ? 'partial' : 'ran'
}
