import path from 'node:path'
import { decodedMappings, type TraceMap } from '@jridgewell/trace-mapping'
import { encode, type SourceMapMappings } from '@jridgewell/sourcemap-codec'
import type { Control, Mark } from '../types.ts'
import { hashText, isGenerated, isJs, normalizeText } from '../text.ts'
import { countProblems, readProgram, type Program } from '../analyze/js.ts'
import { isPage, scriptBlocks } from '../analyze/scripts.ts'
import { agreement, carryOver, identity, isMinified, locateWith, openMap, parseMap, sourcesOf, type Locate, type RawMap } from './mapping.ts'
import { cleanName, holdsOwn, isLibrary, isMarkup, matchByText, matchFile, sourceName, type Disk, type Match } from './names.ts'
import { applyEdits, plant, reporter, type Planted } from './plant.ts'

export interface Source {
  readonly url: string
  readonly code: string
  /** Text of the source map, if there is one. */
  readonly map: string | null
  /** The value of the last statement is used by whoever runs the code, as with `vm.runInThisContext`. */
  readonly keepsValue?: boolean
  /** Extra lines that the engine puts in front, as `new AsyncFunction` does, may be counted in the map. */
  readonly mayShift?: boolean
}
export interface Tools {
  readonly control: Control
  readonly disk: Disk
  /** True for a file saved moments ago, which the CLI may not have listed as changed yet. */
  readonly isFresh: (file: string) => boolean
  readonly nextId: () => number
  /** Time a script or map was written, to notice builds older than their source. Null when unknown. */
  readonly builtBefore?: (file: string) => boolean
}
export interface Script { readonly id: number; readonly file: string; readonly text: string; readonly marks: readonly Mark[] }
export interface Unclear {
  readonly file: string
  readonly why: string
  /** Only a possibility: void when the file is followed anywhere. */
  readonly weak?: true
  /** Hash of the text that could not be followed, when the doubt is about that text alone. */
  readonly hash?: string
}
/** Finds the original line of a place in the planted code, for errors. */
export type Trace = (line: number, col: number) => { readonly file: string; readonly line: number } | null
export interface Result { readonly code: string | null; readonly scripts: readonly Script[]; readonly unclear: readonly Unclear[]; readonly traces: ReadonlyMap<string, Trace> }

const NOTHING: Result = { code: null, scripts: [], unclear: [], traces: new Map() }
/** Above this, reading a script takes several seconds. */
const SIZE_LIMIT = 6_000_000
export const MARKER = /\b__ran\d+\b/

const WHY = {
  noMap: 'It ran as transformed code without a source map. Turn on source maps to follow it.',
  stale: 'The build that ran is older than this file.',
  twins: 'Several files of the repository have this name, and it is not certain which one ran.',
  parse: 'The code that ran could not be read.',
  minified: 'It ran as a minified build, in which lines are merged. Run your development build to follow it.',
  size: 'It is part of a bundle that is too large to follow.',
  text: 'The code that ran differs from this file.',
  page: 'A script of this page ran on its own, outside of the page.',
  lost: 'A build that ran seems to contain it, but could not be tied to this file.',
}

/** Node and some loaders blank types out with spaces, which keeps every position. */
function isSameLayout(code: string, original: string): boolean {
  // A lone carriage return ends a line for the engine only.
  if (/\r(?!\n)/.test(code)) return false
  const strip = (t: string) => t.replace(/(\n?\/\/[#@] ?source(MappingURL|URL)=.*\s*)+$/, '').trimEnd()
  const [a, b] = [strip(normalizeText(code)), strip(original)]
  if (a === b) return true
  if (Math.abs(a.length - b.length) > 0 || !/\S/.test(a)) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && a[i] !== ' ' && a[i] !== ';') return false
  return true
}

/** Jest and others put a function around the untouched text. */
function locateWrapped(code: string, original: string): Locate | null {
  const text = original.trimEnd()
  const at = text.length > 20 && code.length > original.length && !code.includes('\r') ? code.indexOf(text) : -1
  if (at < 0 || code.indexOf(text, at + 1) >= 0) return null
  const above = code.slice(0, at).split('\n')
  const [lines, lead, rows] = [above.length - 1, above.at(-1)!.length, text.split('\n').length]
  return (line, col) => (line <= lines || line > lines + rows || (line === lines + 1 && col < lead) ? null : { line: line - lines, col: line === lines + 1 ? col - lead : col, same: true })
}

export interface Target { readonly file: string; readonly text: string; readonly locate: Locate }

function find(name: string, text: string | null, tools: Tools): Match {
  const match = matchFile(name, text, tools.control, tools.disk) ?? (text === null ? null : matchByText(name, text, tools.control, tools.disk))
  if (match) return match
  const root = `${tools.control.root.replace(/\\/g, '/').replace(/\/$/, '')}/`
  const clean = path.posix.normalize(cleanName(name))
  const relative = clean.toLowerCase().startsWith(root.toLowerCase()) ? clean.slice(root.length) : null
  return relative && !isLibrary(relative) && !isGenerated(relative) && isJs(relative) && tools.isFresh(relative) ? { file: relative } : null
}

/** Changed pages that have this script written into them. Tests, for example, run it without a browser, often with some words around it. */
export function pagesWith(code: string, { control, disk }: Pick<Tools, 'control' | 'disk'>): string[] {
  const own = normalizeText(code).trim()
  return !own ? [] : Object.keys(control.files).filter(isPage).filter((file) => {
    const text = normalizeText(disk.read(path.join(control.root, file)) ?? '')
    return scriptBlocks(file, text).map((b) => text.slice(b.from, b.to).trim()).some((part) => part === own || (part.length >= 20 && own.includes(part)))
  })
}

function targetsOf(source: Source, rows: readonly string[], raw: RawMap | null, map: () => TraceMap, tools: Tools): { targets: Target[]; unclear: Unclear[] } {
  const targets: Target[] = []
  const unclear: Unclear[] = []
  const now = (file: string) => { const t = tools.disk.read(path.join(tools.control.root, file)); return t === null ? null : normalizeText(t) }
  const doubt = (files: readonly string[], why: string, more: Partial<Unclear> = {}) => unclear.push(...files.map((file) => ({ file, why, ...more })))

  if (!raw) {
    const match = find(source.url, source.code, tools)
    if (!match) { doubt(pagesWith(source.code, tools), WHY.page); return { targets, unclear } }
    if ('unclear' in match) { doubt(match.unclear, WHY.twins); return { targets, unclear } }
    const text = now(match.file)
    const wrapped = text === null ? null : locateWrapped(source.code, text)
    if (text !== null && wrapped) targets.push({ file: match.file, text, locate: wrapped })
    else if (text !== null && isSameLayout(source.code, text)) targets.push({ file: match.file, text, locate: identity(rows, source.code.startsWith('\uFEFF') ? 1 : 0) })
    else doubt([match.file], WHY.noMap)
    return { targets, unclear }
  }

  const known = new Set(Object.keys(tools.control.files).map((f) => path.posix.basename(f).toLowerCase()))
  const names = sourcesOf(raw).map((s) => sourceName(s.source, s.root, source.url))
  const own = (): void => {
    const match = isLibrary(source.url) ? null : find(source.url, null, tools)
    if (match && 'file' in match && !unclear.some((u) => u.file === match.file)) doubt([match.file], WHY.text)
  }
  // Names are cheap to check, decoding the map of a large bundle is not.
  if (!names.some((n) => !isLibrary(n) && (known.has(path.posix.basename(cleanName(n)).toLowerCase()) || find(n, null, tools)))) { own(); return { targets, unclear } }

  const trace = map()
  names.forEach((name, index) => {
    if (isLibrary(name) || !trace.sources[index]) return
    const embedded = trace.sourcesContent?.[index]
    const given = embedded == null ? null : normalizeText(embedded)
    const match = find(name, given, tools)
    if (!match) {
      const lost = matchByText(name, null, tools.control, tools.disk)
      // Bundlers shorten names. An unlike text under a name that fits only in part is somebody else's file.
      if (lost && 'unclear' in lost) doubt(lost.unclear.filter((f) => given === null || cleanName(name).toLowerCase().endsWith(`/${f.toLowerCase()}`)), WHY.lost, { weak: true })
      return
    }
    if ('unclear' in match) { doubt(match.unclear, WHY.twins); return }
    const disk = now(match.file)
    const text = given ?? disk
    if (text === null) return
    // A file that was transformed while loading cannot be out of date. A separate build can.
    const separate = cleanName(name).toLowerCase() !== cleanName(source.url).toLowerCase()
    if (given === null && separate && (tools.builtBefore?.(match.file) || agreement(trace, index, rows, text.split('\n')) < 0.7)) { doubt([match.file], WHY.stale); return }

    const shift = source.mayShift && agreement(trace, index, rows, text.split('\n'), 2) > agreement(trace, index, rows, text.split('\n')) ? 2 : 0
    const old = text.split('\n')
    if (isMinified(trace, index, rows, old, shift)) { doubt([match.file], WHY.minified); return }
    const plain = locateWith(trace, index, shift ? [...Array<string>(shift).fill(''), ...rows] : rows, old)
    const locate: Locate = shift ? (line, col) => plain(line + shift, col) : plain
    const carry = given !== null && disk !== null && given !== disk ? carryOver(old, disk.split('\n')) : null
    // Config loaders of Vite and tsup put their own words in front of the first line.
    const isPrefixed = given !== null && disk !== null && disk !== '' && given.endsWith(disk) && !given.slice(0, given.length - disk.length).includes('\n')
    if (carry && (isPrefixed || /^https?:/.test(name))) {
      targets.push({ file: match.file, text: disk!, locate: (line, col) => { const p = locate(line, col); return p && carry(p) } })
    } else targets.push({ file: match.file, text, locate })
  })
  if (!targets.length) own()
  return { targets, unclear }
}

/** The last line of defence: code that does not read exactly as well as before is never run. */
function isSound(name: string, before: Program, code: string): boolean {
  try { return countProblems(name, code) <= before.problems } catch { return false }
}

/** Plants markers in one script. Returns no code when nothing of the diff is in it. */
export function instrument(source: Source, tools: Tools): Result {
  const code = source.code
  if (MARKER.test(code) || isMarkup(source.url) || (isLibrary(cleanName(source.url)) && !holdsOwn(cleanName(source.url), code, Object.keys(tools.control.files)))) return NOTHING
  const inner = instrumentEvals(source, tools)
  if (inner.code !== null) return inner
  const rows = code.split('\n')
  const raw = source.map === null ? null : parseMap(source.map)
  let opened: TraceMap | null = null
  const map = () => (opened ??= openMap(raw!))
  let found: ReturnType<typeof targetsOf>
  try { found = targetsOf(source, rows, raw, map, tools) } catch { return inner }
  if (!found.targets.length) return { ...inner, unclear: [...inner.unclear, ...found.unclear] }

  const { main, footer } = splitFooter(code)
  const planted = plantInto(cleanName(source.url), main, found.targets, tools, source.keepsValue === true)
  if ('why' in planted) return { ...inner, unclear: [...found.unclear, ...found.targets.map((t) => ({ file: t.file, why: planted.why, ...(planted.why === WHY.parse ? { hash: hashText(t.text) } : {}) }))] }
  const { scripts, body, shifts, trace } = planted
  if (body === null) return { ...inner, scripts, unclear: found.unclear }
  return { code: `${body}${raw && opened ? withMap(footer, moveMap(raw, opened, shifts)) : footer}`, scripts, unclear: found.unclear, traces: new Map([[source.url, trace]]) }
}

interface Body { /** Null when no marker was needed. */ readonly body: string | null; /** Offset at which the added functions begin. */ readonly tail: number; readonly scripts: readonly Script[]; readonly shifts: Map<number, [number, number][]>; readonly trace: Trace }

/** Plants the markers for these files into one script, or tells why it could not. */
export function plantInto(name: string, main: string, targets: readonly Target[], tools: Tools, keepsValue: boolean, marks: { /** Number of markers that share the id already. */ readonly from: number; readonly size: number } | null = null): Body | { readonly why: string } {
  if (main.length > SIZE_LIMIT) return { why: WHY.size }
  let program: Program
  // Always the whole script: a part of it could begin inside a string.
  try { program = readProgram(name, main, false) } catch { return { why: WHY.parse } }

  const scripts: Script[] = []
  const edits: Planted['edits'][number][] = []
  let tail = ''
  for (const target of targets) {
    const known = tools.control.files[target.file]
    const ranges = known && known.hash === hashText(target.text) ? known.ranges : null
    const long = ranges ? new Set(known!.long) : null
    const id = tools.nextId()
    const planted = plant(program, main, id, target.locate, (line) => !ranges || ranges.some(([a, b]) => line >= a && line <= b), (line) => !long || long.has(line), keepsValue, marks?.from)
    scripts.push({ id, file: target.file, text: target.text, marks: planted.marks })
    if (!planted.marks.length) continue
    edits.push(...planted.edits)
    tail += reporter(id, marks?.size ?? planted.marks.length)
  }
  const { code, shifts } = applyEdits(main, edits)
  const body = `${code}\n${tail}`
  if (tail && !isSound(name, program, body)) return { why: WHY.parse }
  const trace: Trace = (line, col) => {
    const by = (shifts.get(line - 1) ?? []).findLast(([at, total]) => at + total <= col)?.[1] ?? 0
    for (const t of targets) { const p = t.locate(line, col - by); if (p) return { file: t.file, line: p.line } }
    return null
  }
  return { body: tail ? body : null, tail: code.length, scripts, shifts, trace }
}

/** Separates the comments that name the source map. Only complete lines at the very end count. */
function splitFooter(code: string): { main: string; footer: string } {
  let end = code.length
  for (;;) {
    const trimmed = code.slice(0, end).trimEnd().length
    const start = code.lastIndexOf('\n', trimmed - 1) + 1
    if (!/^\/\/[#@] ?source(MappingURL|URL)=\S*$/.test(code.slice(start, trimmed)) || start === 0) break
    end = start - 1
  }
  return { main: code.slice(0, end), footer: code.slice(end) }
}

/** Shifts the columns of a map to match the planted code, so stack traces and developer tools stay right. */
function moveMap(raw: RawMap, map: TraceMap, shifts: Map<number, [number, number][]>): string | null {
  const lines = decodedMappings(map)
  if (raw.sections || lines.length > 20_000) return null
  const moved = lines.map((segments, line) => {
    const list = shifts.get(line)
    if (!list) return segments
    return segments.map((s) => {
      let by = 0
      for (const [col, total] of list) { if (col > s[0]) break; by = total }
      return [s[0] + by, ...s.slice(1)]
    })
  })
  return JSON.stringify({ ...raw, version: 3, mappings: encode(moved as unknown as SourceMapMappings) })
}
function withMap(footer: string, map: string | null): string {
  if (!map) return footer
  const data = `//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(map).toString('base64')}`
  return /sourceMappingURL=/.test(footer) ? footer.replace(/\/\/[#@] ?sourceMappingURL=[^\n]*/, () => data) : `${footer}\n${data}`
}

const EVAL = /\beval\((?:__webpack_require__\.ts\()?("(?:[^"\\]|\\[^])*")\)/g

/** webpack's `eval` devtools keep every module as a string inside the bundle. */
function instrumentEvals(source: Source, tools: Tools): Result {
  if (!source.code.includes('eval(')) return NOTHING
  const scripts: Script[] = []
  const unclear: Unclear[] = []
  const traces = new Map<string, Trace>()
  const known = Object.keys(tools.control.files).map((f) => path.posix.basename(f))
  let changed = false
  const code = source.code.replace(EVAL, (all, literal: string) => {
    // Only modules whose footer names a changed file are worth decoding.
    const end = literal.slice(-600)
    if (!known.some((n) => end.includes(n) || end.includes(encodeURIComponent(n))) && !/sourceMappingURL=data:/.test(literal)) return all
    let text: string
    try { text = JSON.parse(literal) as string } catch { return all }
    const url = /\/\/[#@] ?sourceURL=(\S+)/.exec(text)?.[1] ?? source.url
    const data = inlineMap(text)
    const result = instrument({ url, code: text, map: data }, tools)
    scripts.push(...result.scripts)
    unclear.push(...result.unclear)
    for (const [name, trace] of result.traces) traces.set(name, trace)
    if (result.code === null) return all
    changed = true
    return all.replace(literal, () => JSON.stringify(result.code))
  })
  return { code: changed ? code : null, scripts, unclear, traces }
}

/** The comment must end its line. Inside the text modules of webpack it is followed by more text. */
const COMMENT = /(?:^|[\s;})])\/\/[#@] ?sourceMappingURL=([^\s"'`\\]+)[ \t]*$/gm

function mapComment(code: string): string | null {
  const from = code.lastIndexOf('sourceMappingURL=')
  if (from < 0) return null
  // Maps can be megabytes long, so look only at the lines around the last few mentions.
  for (let at = from, tries = 0; at >= 0 && tries < 4; at = at ? code.lastIndexOf('sourceMappingURL=', at - 1) : -1, tries++) {
    const start = code.lastIndexOf('\n', at) + 1
    const end = code.indexOf('\n', at)
    const line = code.slice(Math.max(start, at - 40), end < 0 ? undefined : end)
    const found = [...line.matchAll(COMMENT)].at(-1)?.[1]
    if (found) return found
  }
  return null
}

/** Reads a map written into the code itself. */
export function inlineMap(code: string): string | null {
  const data = /^data:[^,]*?(;base64)?,(.*)$/s.exec(mapComment(code) ?? '')
  if (!data) return null
  try { return data[1] ? Buffer.from(data[2]!, 'base64').toString('utf8') : decodeURIComponent(data[2]!) } catch { return null }
}
/** Address of a map kept in another file. */
export function mapAddress(code: string): string | null {
  const found = mapComment(code)
  return found && !found.startsWith('data:') ? found : null
}
