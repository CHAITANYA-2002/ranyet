import { FlattenMap, TraceMap, decodedMappings, traceSegment } from '@jridgewell/trace-mapping'
import type { Pos } from '../types.ts'

export interface RawMap { readonly version?: number; readonly sources?: (string | null)[]; readonly sourcesContent?: (string | null)[]; readonly sourceRoot?: string; readonly sections?: { readonly map: RawMap }[] }

export function parseMap(text: string): RawMap | null {
  try { return JSON.parse(text.replace(/^\)\]\}'[^\n]*\n/, '')) as RawMap } catch { return null }
}
export const openMap = (raw: RawMap): TraceMap => new FlattenMap(raw as ConstructorParameters<typeof FlattenMap>[0]) as unknown as TraceMap

export const sourcesOf = (map: RawMap): { source: string; root: string }[] => [
  ...(map.sources ?? []).flatMap((source) => (source ? [{ source, root: map.sourceRoot ?? '' }] : [])), ...(map.sections ?? []).flatMap((s) => sourcesOf(s.map)),
]

const WORD = /[\w$\u0080-\uffff]+/y
const QUOTES = /["'`]/
const JSX_CALL = /^(_?jsxs?(DEV)?|_?createElement|_?h|React|_react\w*|import_\w+|\(0)\b/

/** True when both places start with the same word, number, string or sign. */
export function sameToken(a: string, atA: number, b: string, atB: number): boolean {
  const word = (text: string, at: number) => { WORD.lastIndex = at; return WORD.exec(text)?.[0] }
  const [x, y] = [word(a, atA), word(b, atB)]
  if (x !== undefined && y !== undefined) return x === y || (/^(const|let|var)$/.test(x) && /^(const|let|var)$/.test(y))
  const [p, q] = [a[atA] ?? '', b[atB] ?? '']
  if (q === '<') return JSX_CALL.test(a.slice(atA, atA + 24)) || p === '<'
  if (QUOTES.test(p) && QUOTES.test(q)) return a.slice(atA + 1, atA + 5).replace(/["'`\\].*$/, '') === b.slice(atB + 1, atB + 5).replace(/["'`\\].*$/, '')
  return p !== '' && p === q && x === undefined && y === undefined
}

export interface Place extends Pos { readonly same: boolean }
/** Finds the original place of generated code, or null when it is not certain enough. */
export type Locate = (line: number, col: number) => Place | null

/** `lead`: width of a byte order mark in front of the first line, which the text of the file does not have. */
export const identity = (rows: readonly string[], lead = 0): Locate => (line, col) => (line <= rows.length ? { line, col: line === 1 ? Math.max(0, col - lead) : col, same: true } : null)

const indent = (row: string) => row.search(/\S/)
/** Only blanks, comments and opening brackets lie between a mapping and the code it speaks for. */
const NOTHING = /^(?:\s|\/\*.*?\*\/|\()*$/

/** The dev server of Vite puts these in front of the first line and leaves the map as it was. */
const VITE_WORDS = /^(?:import \{ createHotContext as __vite__createHotContext \} from "[^"]*";|import\.meta\.hot = __vite__createHotContext\("[^"]*"\);|import\.meta\.env = \{.*?\};)+/

/** Length of text in front of the first line that the map does not know about. Only believed when the words then agree better. */
function unmappedLead(map: TraceMap, source: number, row: string, original: readonly string[]): number {
  const lead = VITE_WORDS.exec(row)?.[0].length ?? 0
  if (!lead) return 0
  const agree = (by: number) => (decodedMappings(map)[0] ?? []).filter((s) => s.length > 1 && s[1] === source && sameToken(row, s[0] + by, original[s[2]!] ?? '', s[3]!)).length
  return agree(lead) > agree(0) ? lead : 0
}

/**
 * Vite 8 puts words in front of the first line of a config file, but shows the text without them. Its map then
 * names columns that the line does not have. Returns how far they are off.
 */
function hiddenLead(map: TraceMap, source: number, generated: readonly string[], first: string): number {
  const found = decodedMappings(map).flatMap((line, i) => line.filter((s) => s.length > 1 && s[1] === source && s[2] === 0).map((s) => ({ row: generated[i] ?? '', at: s[0], col: s[3]! })))
  if (!found.some((s) => s.col > first.length)) return 0
  const lead = Math.min(...found.map((s) => s.col)) - indent(first)
  return found.filter((s) => sameToken(s.row, s.at, first, s.col - lead)).length > found.length / 2 ? lead : 0
}

export function locateWith(map: TraceMap, source: number, generated: readonly string[], original: readonly string[]): Locate {
  const lead = unmappedLead(map, source, generated[0] ?? '', original)
  const hidden = hiddenLead(map, source, generated, original[0] ?? '')
  return (line, col) => {
    const by = line === 1 ? lead : 0
    if (col < by) return null
    const segment = traceSegment(map, line - 1, col - by)
    if (!segment || segment.length === 1 || segment[1] !== source) return null
    const row = generated[line - 1] ?? ''
    const [, , sourceLine] = segment
    const sourceCol = segment[3] - (sourceLine === 0 ? hidden : 0)
    const from = segment[0] + by
    const old = original[sourceLine]
    if (old === undefined) return null
    const place = (at: number): Place => ({ line: sourceLine + 1, col: at, same: sameToken(row, col, old, at) })
    const onCode = sourceCol >= indent(old)
    if (onCode && NOTHING.test(row.slice(from, col))) return place(sourceCol)
    // Some maps only know lines. Where the text was not transformed, the distance is the same on both sides.
    if (row.slice(from, col + 1) === old.slice(sourceCol, sourceCol + col + 1 - from)) return place(sourceCol + col - from)
    if (row.trim() === old.trim()) return place(indent(old) + col - indent(row))
    return !onCode && col === indent(row) ? place(indent(old)) : null
  }
}

type Segment = ReturnType<typeof decodedMappings>[number][number]
/** Some maps have an entry for every character. Only the first one of a word says something about the word. */
const isWordStart = (row: string, s: Segment, before: Segment | undefined): boolean =>
  !(before && before.length > 1 && before[1] === s[1] && before[2] === s[2] && before[3] === s[3]) && !/[\w$]/.test(row[s[0] - 1] ?? '')

/** Share of mapped words that are the same on both sides. A build made from an older text scores low. */
export function agreement(map: TraceMap, source: number, generated: readonly string[], original: readonly string[], shift = 0): number {
  let same = 0
  let all = 0
  const lines = decodedMappings(map)
  const every = Math.max(1, Math.floor(lines.length / 400))
  for (let i = 0; i < lines.length && all < 600; i += every) {
    const row = generated[i - shift]
    if (row === undefined) continue
    for (const [n, s] of lines[i]!.entries()) {
      if (s.length === 1 || s[1] !== source || !isWordStart(row, s, lines[i]![n - 1])) continue
      const old = original[s[2]]
      if (old === undefined || !/[\w$]/.test(old[s[3]] ?? '') || !/[\w$]/.test(row[s[0]] ?? '')) continue
      all += 1
      if (sameToken(row, s[0], old, s[3])) same += 1
    }
  }
  return all ? same / all : 1
}

const KEYWORD = /^(async|await|break|case|catch|class|const|continue|debugger|default|delete|else|enum|export|extends|finally|function|import|instanceof|interface|return|static|super|switch|this|throw|typeof|void|while|with|yield)$/
/**
 * Minifiers merge statements, so one place in their code can stand for several in the original. They give
 * themselves away by writing `true` as `!0`, or by renaming most variables.
 */
export function isMinified(map: TraceMap, source: number, generated: readonly string[], original: readonly string[], shift: number): boolean {
  let renamed = 0
  let all = 0
  /** Helpers and counters that tools add all point to the same few words, so each place counts once. */
  const seen = new Set<string>()
  // Svelte writes `$.get(count)` for `count`.
  const isSvelte = /\.svelte(\?|$)/.test(map.sources[source] ?? '')
  const lines = decodedMappings(map)
  for (let i = 0; i < lines.length && all < 3000; i++) {
    const row = generated[i - shift]
    if (row === undefined) continue
    for (const [n, s] of lines[i]!.entries()) {
      if (s.length === 1 || s[1] !== source || !isWordStart(row, s, lines[i]![n - 1])) continue
      const old = original[s[2]]?.slice(s[3], s[3] + 40) ?? ''
      const now = row.slice(s[0], s[0] + 40)
      if (/^(true|false)\b/.test(old) && /^![01](?![\w.])/.test(now)) return true
      const [a, b] = [/^[A-Za-z_$][\w$]*/.exec(old)?.[0], /^[A-Za-z_$][\w$]*/.exec(now)?.[0]]
      if (!a || !b || a.length < 4 || KEYWORD.test(a) || row[s[0] - 1] === '.' || (isSvelte && now.startsWith('$.')) || seen.has(`${s[2]}:${s[3]}`)) continue
      seen.add(`${s[2]}:${s[3]}`)
      all += 1
      if (a !== b && b.length < 3) renamed += 1
    }
  }
  return all > 5 && renamed / all > 0.15
}

/**
 * Some tools hand the map text that they already rewrote a little, such as changed import names. When most
 * lines equal the file on disk, positions can still be carried over: exactly on equal lines, and by the
 * common start or end of the others.
 */
export function carryOver(given: readonly string[], disk: readonly string[]): ((place: Place) => Place | null) | null {
  if (given.length !== disk.length && given.length !== disk.length + 1) return null
  const rows = Math.min(given.length, disk.length)
  let equal = 0
  for (let i = 0; i < rows; i++) if (given[i] === disk[i]) equal += 1
  if (equal < rows / 3) return null
  return ({ line, col, same }) => {
    const [a, b] = [given[line - 1], disk[line - 1]]
    if (a === undefined || b === undefined) return null
    if (a === b || a.slice(0, col + 1) === b.slice(0, col + 1)) return { line, col, same }
    const fromEnd = a.length - col
    return a.slice(col) === b.slice(b.length - fromEnd) ? { line, col: b.length - fromEnd, same } : null
  }
}
