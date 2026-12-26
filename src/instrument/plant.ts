import type { Mark } from '../types.ts'
import type { Program } from '../analyze/js.ts'
import type { Site } from '../analyze/walk.ts'
import type { Locate, Place } from './mapping.ts'

/** Global through which planted code reports. The one name that planted code relies on, as programs may redefine any other. */
export const HOST = '__ranyetHost'

/** Everything planted stands between these signs, so that agent/hide.ts can show the text of a function as it was. */
const signed = (text: string) => `/*+ran*/${text}/*-ran*/`

/**
 * `typeof` keeps this safe where the reporter does not exist, for example when a test tool sends the text
 * of a function to another process.
 */
const call = (id: number, mark: number) => `typeof __ran${id}<"u"&&__ran${id}(${mark})`

/** Added once per script. Function declarations exist before any module code runs, also in import cycles. */
export const reporter = (id: number, size: number): string =>
  `;function __ran${id}(i){try{var s=__ran${id}.s;if(!s){if(typeof ${HOST}!="function")return;s=__ran${id}.s=${HOST}(${id},${size})}s[i]||s.hit(i)}catch(e){}}`

interface Edit { readonly at: number; readonly text: string; /** Position among edits at the same place. */ readonly order: number }
export interface Planted { readonly marks: readonly Mark[]; readonly edits: readonly Edit[] }

const openAt = (at: number, to: number, text: string): Edit => ({ at, text: signed(text), order: 1e9 - (to - at) })
const closeAt = (at: number, from: number, text: string): Edit => ({ at, text: signed(text), order: (at - from) - 1e9 })

/** Test runners find these calls by their column and then write into the test file. */
const BY_COLUMN = /InlineSnapshot\(|toMatchAriaSnapshot\(/

/** Chooses where markers go. `wanted` says whether an original line matters for the diff. */
export function plant(program: Program, code: string, id: number, locate: Locate, wanted: (line: number) => boolean, isLong: (line: number) => boolean, keepsValue: boolean): Planted {
  const marks: Mark[] = []
  const edits: Edit[] = []
  const starts = lineStarts(code)
  const place = (offset: number): Place | null => {
    const line = lineAt(starts, offset)
    return locate(line, offset - starts[line - 1]!)
  }

  /** The start of the region, and the first word in it that is surely the same in the original. */
  const placesOf = (site: Site): Place[] => {
    const first = place(site.from === site.to ? site.from : offsetOf(site, starts))
    if (first?.same) return [first]
    const found = first ? [first] : []
    const words = /[\w$\u0080-\uffff]+/g
    words.lastIndex = offsetOf(site, starts)
    for (let tries = 0, m = words.exec(code); m && m.index < site.inner && tries < 12; tries++, m = words.exec(code)) {
      const at = place(m.index)
      if (at?.same) return [...found, at]
    }
    return found
  }

  const rows = BY_COLUMN.test(code) ? code.split('\n') : null
  const isFixed = (...offsets: number[]) => rows !== null && offsets.some((o) => BY_COLUMN.test(rows[lineAt(starts, o) - 1]!))
  const homes = new Map<number, Place>()
  const planted = new Map<number, number>()
  const mark = (m: Omit<Mark, 'at'>, at: readonly Place[]) => marks.push({ ...m, at }) - 1

  for (const site of program.sites) {
    if (site.kind === 'none') continue
    const at = placesOf(site)
    if (at[0]) homes.set(site.id, at[0])
    if (site.planting === 'none' || !at.some((p) => wanted(p.line))) continue
    const { from, to } = site
    if (site.isExport || isFixed(from, ...(site.planting === 'before' ? [] : [to]))) { mark({ mark: 'quiet', type: site.type, guard: site.guard }, at); continue }
    let around: number | undefined
    for (let p = site.parent; p !== null && around === undefined; p = program.sites[p]!.parent) around = planted.get(p)
    const index = mark({ mark: 'start', type: site.type, guard: site.guard, ...(around === undefined ? {} : { inside: around }) }, at)
    const text = call(id, index)
    // A declaration has no value, so the last value of the script stays what it was.
    const alone = keepsValue ? `{let _=${text}}` : `${text};`
    planted.set(site.id, index)
    if (site.planting === 'before') edits.push(openAt(from, to, alone))
    else if (site.planting === 'block') edits.push(openAt(from, to, `{${alone}`), closeAt(to, from - 2, '}'))
    else edits.push(openAt(from, to, `(${text},`), closeAt(to, from, ')'))
  }

  // Later lines of long statements. One marker per line is enough.
  const seen = new Set<string>()
  for (const step of program.steps) {
    const home = homes.get(step.owner)
    if (!home || !planted.has(step.owner) || step.isExport || isFixed(step.from, step.to)) continue
    const at = place(step.from)
    if (!at?.same || at.line <= home.line || !wanted(at.line) || seen.has(`${step.owner}:${at.line}`)) continue
    seen.add(`${step.owner}:${at.line}`)
    const owner = program.sites[step.owner]!
    const { from, to } = step
    edits.push(openAt(from, to + 0.5, `(${call(id, mark({ mark: 'step', type: owner.type, guard: owner.guard }, [at]))},`), closeAt(to, from - 0.5, ')'))
  }

  // Whether a long statement got to its end.
  for (const site of program.sites) {
    const home = homes.get(site.id)
    if (!home || !planted.has(site.id) || !isLong(home.line) || isFixed(site.to, ...(site.value ?? []))) continue
    const done = () => call(id, mark({ mark: 'done', type: site.type, guard: site.guard }, [home]))
    if (site.value) {
      // An array evaluates its items in order, so the marker comes after the value and the value is kept.
      const [from, to] = site.value
      edits.push(openAt(from, to + 0.25, '[('), closeAt(to, from - 0.25, `),${done()}][0]`))
    } else if (/^(ExpressionStatement|VariableDeclaration|ExportDefaultDeclaration)$/.test(site.type)) {
      edits.push(closeAt(site.to, site.from - 1, keepsValue ? `;{let _=${done()}}` : `;${done()};`))
    }
  }
  // At the very start of the script, but behind `#!` lines and directives such as 'use strict'.
  if (marks.length && !isFixed(program.start)) {
    const text = signed(`;{let _=${call(id, mark({ mark: 'alive', type: '', guard: '' }, []))}};`)
    edits.push({ at: program.start, text, order: -2e9 })
  }
  return { marks, edits }
}

/** The statement itself, without an `export` or label in front of it. */
const offsetOf = (site: Site, starts: readonly number[]) => starts[site.start.line - 1]! + site.start.col

export function lineStarts(code: string): number[] {
  const starts = [0]
  for (let i = code.indexOf('\n'); i >= 0; i = code.indexOf('\n', i + 1)) starts.push(i + 1)
  return starts
}
export function lineAt(starts: readonly number[], offset: number): number {
  let low = 0
  let high = starts.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (starts[middle]! <= offset) low = middle + 1
    else high = middle
  }
  return low
}

export function applyEdits(code: string, edits: readonly Edit[]): { code: string; shifts: Map<number, [number, number][]> } {
  const sorted = edits.map((e, i) => ({ ...e, i })).sort((a, b) => a.at - b.at || a.order - b.order || a.i - b.i)
  const starts = lineStarts(code)
  /** Per 0-based line: columns after which text moved right, and by how much. */
  const shifts = new Map<number, [number, number][]>()
  const parts: string[] = []
  let done = 0
  for (const e of sorted) {
    parts.push(code.slice(done, e.at), e.text)
    done = e.at
    const line = lineAt(starts, e.at) - 1
    const list = shifts.get(line) ?? []
    shifts.set(line, list)
    list.push([e.at - starts[line]!, (list.at(-1)?.[1] ?? 0) + e.text.length])
  }
  parts.push(code.slice(done))
  return { code: parts.join(''), shifts }
}
