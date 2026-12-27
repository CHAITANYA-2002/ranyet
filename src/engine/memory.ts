/**
 * What ran in earlier runs. Only "it ran" is kept, together with the text that ran, and it counts for as long as
 * that code stays the same. That an earlier run did not reach a line says nothing, so it is not kept.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Analysis, Region } from '../types.ts'
import type { Judgement, RegionState } from './judge.ts'

/** `ran`: the last line that was reached, per region. 0 for a default value that was not needed. `at`: when it was written. */
export interface Kept { readonly text: string; readonly ran: Readonly<Record<string, number>>; readonly at: number; /** Why the last run could not follow this text. */ readonly doubt?: { readonly why: string } }
export interface Memory { readonly version: 1; /** Number of runs since the start or since they were forgotten. */ readonly runs: number; readonly last: { readonly command: string; readonly time: string } | null; readonly files: Readonly<Record<string, Kept>> }

export const NO_MEMORY: Memory = { version: 1, runs: 0, last: null, files: {} }
const KEEP_MS = 30 * 24 * 3600 * 1000
const MAX_CHARS = 20_000_000

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isKept = (v: unknown): v is Kept => isObject(v) && typeof v.text === 'string' && typeof v.at === 'number' && isObject(v.ran) && Object.values(v.ran).every((n) => typeof n === 'number')
  && (v.doubt === undefined || (isObject(v.doubt) && typeof v.doubt.why === 'string'))
const isLast = (v: unknown): boolean => isObject(v) && typeof v.command === 'string' && typeof v.time === 'string'

export function readMemory(file: string): Memory {
  try {
    const found = JSON.parse(fs.readFileSync(file, 'utf8')) as Memory
    if (!isObject(found) || found.version !== 1 || typeof found.runs !== 'number' || !isObject(found.files) || (found.runs > 0 && !isLast(found.last))) return NO_MEMORY
    return { ...found, files: Object.fromEntries(Object.entries(found.files).filter(([, v]) => isKept(v) && Date.now() - v.at < KEEP_MS)) }
  } catch { return NO_MEMORY }
}

const TRIES = 100
const PAUSE_MS = 10
/** A run that was killed while it wrote must not hold up the others. */
const STALE_MS = 5000
const pause = (): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PAUSE_MS) }
const isStale = (lock: string): boolean => { try { return Date.now() - fs.statSync(lock).mtimeMs > STALE_MS } catch { return false } }

/** Drops what no run will ask for any more: results of folders that nobody used for a month, and drafts of runs that were killed. */
export function tidyMemory(folder: string): void {
  try {
    for (const name of fs.readdirSync(folder)) {
      const file = path.join(folder, name)
      if (/\.json(\.lock|\.\d+\.tmp)?$/.test(name) && Date.now() - fs.statSync(file).mtimeMs > KEEP_MS) fs.rmSync(file, { force: true })
    }
  } catch { /* the next time */ }
}

/** Reads, changes and writes in one go. Two runs that end at the same moment would otherwise drop the result of one of them. */
export function updateMemory(file: string, change: (found: Memory) => Memory): void {
  const lock = `${file}.lock`
  let own: number | null = null
  try { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }) } catch { return }
  for (let i = 0; i < TRIES && own === null; i++) {
    try { own = fs.openSync(lock, 'wx', 0o600) } catch {
      if (isStale(lock)) try { fs.rmSync(lock, { force: true }) } catch { /* somebody else was faster */ }
      pause()
    }
  }
  // Without the lock after a whole second: writing is still better than keeping nothing.
  try { writeMemory(file, change(readMemory(file))) } finally {
    if (own !== null) { fs.closeSync(own); try { fs.rmSync(lock, { force: true }) } catch { /* it gets old by itself */ } }
  }
}

/** Windows does not exchange a file that somebody reads at this moment. */
function exchange(draft: string, file: string): void {
  for (let i = 0; ; i++) try { return fs.renameSync(draft, file) } catch (error) { if (i === 10) throw error; pause() }
}

/** It holds source code, so only the user may read it. A half-written file is never left behind. */
function writeMemory(file: string, memory: Memory): void {
  let size = 0
  // The newest first, so that a very large project loses the oldest ones.
  const files = Object.entries(memory.files).sort((a, b) => b[1].at - a[1].at).filter(([, v]) => (size += v.text.length) <= MAX_CHARS)
  const draft = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(draft, JSON.stringify({ ...memory, files: Object.fromEntries(files) }), { mode: 0o600 })
    exchange(draft, file)
  } catch { try { fs.rmSync(draft, { force: true }) } catch { /* nothing to tidy up */ } }
}

/** Results of two runs that went on at the same time. For another text the newer one counts. */
export function mergeKept(mine: Readonly<Record<string, Kept>>, theirs: Readonly<Record<string, Kept>>): Record<string, Kept> {
  const all = { ...theirs, ...mine }
  for (const [path, other] of Object.entries(theirs)) {
    const own = mine[path]
    if (!own || own === other) continue
    if (own.text !== other.text) { all[path] = own.at >= other.at ? own : other; continue }
    const ran = { ...other.ran }
    for (const [name, last] of Object.entries(own.ran)) ran[name] = Math.max(last, ran[name] ?? 0)
    all[path] = { ...own, ran }
  }
  return all
}

/** Regions are named by what they are and where, because their numbers can change with the next version of a parser. */
const nameOf = (r: Region): string => `${r.kind} ${r.type} ${r.guard} ${r.start.line}:${r.start.col}-${r.end.line}:${r.end.col}`

export function toKept(analysis: Analysis, judged: Judgement): Record<string, number> {
  const ran: Record<string, number> = {}
  for (const r of analysis.regions) {
    const state = judged.regions[r.id]
    if (state === 'spare') ran[nameOf(r)] = 0
    if (state !== 'ran') continue
    let last = r.start.line
    while (last < r.end.line && judged.at(r.id, last + 1) === 'ran') last += 1
    ran[nameOf(r)] = last
  }
  return ran
}

export function fromKept(analysis: Analysis, ran: Kept['ran']): Judgement {
  const last = analysis.regions.map((r) => (Object.hasOwn(ran, nameOf(r)) ? ran[nameOf(r)]! : null))
  const states = last.map((l): RegionState => (l === null ? 'none' : l === 0 ? 'spare' : 'ran'))
  return { regions: states, at: (id, line) => { const l = last[id]; return l === null || l === undefined ? 'none' : l === 0 ? (line > analysis.regions[id]!.start.line ? 'none' : 'spare') : line <= l ? 'ran' : 'none' } }
}
