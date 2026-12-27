/** Shared by the hook in the main thread and the loader thread: reads the diff, plants markers, reports. */
import childProcess from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { AgentNote, Control } from '../types.ts'
import { hashText, isBuildOutput, isGenerated, isJs, normalizeText, toPosix } from '../text.ts'
import { inlineMap, instrument, mapAddress, MARKER, type Source } from '../instrument/instrument.ts'
import { isPage, scriptBlocks } from '../analyze/scripts.ts'
import { cleanName, holdsOwn, isBundle, isLibrary, type Disk } from '../instrument/names.ts'

// Tests replace functions such as fs.writeFileSync or JSON.stringify. These copies were taken before that, and
// they are the lowest ones: fs.appendFileSync, for example, calls the public fs.writeFileSync.
const { closeSync, fstatSync, openSync, readSync, statSync, writeSync } = fs
const realPath = fs.realpathSync.native
const { spawnSync } = childProcess
const { parse, stringify } = JSON
const now = Date.now.bind(Date)

function readText(file: string): string {
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(fstatSync(fd).size)
    let at = 0
    for (let n = 1; n && at < buffer.length; at += n) n = readSync(fd, buffer, at, buffer.length - at, at)
    return buffer.toString('utf8', 0, at)
  } finally { closeSync(fd) }
}

const MEASURED = 'a coverage tool measures this run, and markers would change its numbers'
const FRESH_MS = 10_000
const RETRY_LIMIT = 50_000
/** Ids from here on were given out by a loader thread. */
export const LOADER_IDS = 1_000_000_000

export const scriptName = (own: string, pid: number, id: number): string => (id > LOADER_IDS ? `node-${pid}-loader-${id}` : `${own}-${id}`)

export type Planter = ReturnType<typeof createPlanter>

/** `paused` is shared with the loader thread: 1 when a coverage tool measures this process. */
export function createPlanter(dir: string, name: string, firstId: number, paused = new Int32Array(new SharedArrayBuffer(4))) {
  const controlFile = path.join(dir, 'control.json')
  const spool = path.join(dir, 'spool', `${name}.jsonl`)

  let waiting: string[] = []
  let out: number | null = null
  let isBusy = false
  const append = (text: string): void => { try { writeSync(out ??= openSync(spool, 'a'), text) } catch (error) { out = null; throw error } }
  /** False when the record is lost. A record that must wait counts as written. */
  const write = (record: object): boolean => {
    if (isBusy) return false
    isBusy = true
    try {
      const line = `${stringify(record)}\n`
      try {
        append(waiting.length ? waiting.join('') + line : line)
        waiting = []
      } catch {
        if (waiting.length >= RETRY_LIMIT) return false
        if (!waiting.length) process.once('exit', rescue)
        waiting.push(line)
      }
      return true
    } finally { isBusy = false }
  }
  const said = new Set<string>()
  const note = (n: AgentNote): void => {
    const key = stringify(n)
    if (said.has(key)) return
    said.add(key)
    write({ t: 'note', ...n })
  }

  /** Tries again to write what could not be written, for example while a test had replaced the file system. */
  const flush = (): void => {
    if (!waiting.length) return
    const rest = waiting
    waiting = []
    try { append(rest.join('')) } catch { waiting = rest }
  }

  /**
   * The last chance for records that still wait when the program ends. Tools such as mock-fs replace the lowest
   * functions of the file system, and not every test puts them back. A process of its own has the real ones.
   */
  const rescue = (): void => {
    flush()
    if (!waiting.length) return
    const { NODE_OPTIONS: _, NODE_V8_COVERAGE: __, ...env } = process.env
    try {
      spawnSync(process.execPath, ['-e', 'const fs = require("fs"); fs.appendFileSync(process.argv[1], fs.readFileSync(0))', spool], {
        input: waiting.join(''), env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, timeout: 10_000,
      })
      waiting = []
    } catch { /* nothing more can be done */ }
  }

  let control: Control | null = null
  let stamp = 0
  let names = new Set<string>()
  /** A page changed. Tests may run its scripts without a browser, under any name. */
  let hasPages = false
  const readControl = (): Control | null => {
    try {
      const { mtimeMs } = statSync(controlFile)
      if (mtimeMs !== stamp) {
        control = parse(readText(controlFile)) as Control
        stamp = mtimeMs
        names = new Set(Object.keys(control.files).map((f) => path.posix.basename(f)))
        hasPages = [...names].some(isPage)
      }
    } catch { /* being replaced right now: keep the last one */ }
    return control
  }
  let lastId = firstId
  const disk: Disk = {
    read: (file) => { try { return readText(file) } catch { return null } },
    same: (a, b) => { try { const [x, y] = [statSync(a), statSync(b)]; return x.ino === y.ino && x.dev === y.dev } catch { return false } },
  }
  const isFresh = (file: string): boolean => { try { return now() - statSync(path.join(control!.root, file)).mtimeMs < FRESH_MS } catch { return false } }
  const inRepo = (file: string): string | null => {
    const root = `${toPosix(control!.root).replace(/\/$/, '')}/`.normalize('NFC')
    const full = toPosix(file).normalize('NFC')
    return full.toLowerCase().startsWith(root.toLowerCase()) ? full.slice(root.length) : null
  }

  const unclear = (file: string, why: string, more: { readonly unless?: string; readonly hash?: string } = {}) => {
    const key = stringify([file, why, more])
    if (!said.has(key)) { said.add(key); write({ t: 'unclear', file, why, ...more }) }
  }
  /** Planted code by the name it runs under, where no source map belongs to it. */
  const planted = new Map<string, string>()
  /** Code of changed files that was handed over without markers, because none was needed. */
  const plain = new Set<string>()
  /** Workspaces link packages of the repository into node_modules. */
  const unlink = (url: string): string => {
    const file = cleanName(url)
    if (!isLibrary(file) || !names.has(path.posix.basename(file))) return url
    try { const real = toPosix(realPath(file)); return isLibrary(real) ? url : real } catch { return url }
  }
  const readMap = (url: string, code: string): { text: string | null; file: string | null } => {
    const inline = inlineMap(code)
    if (inline !== null) return { text: inline, file: null }
    const address = mapAddress(code)
    if (!address || /^https?:/.test(address)) return { text: null, file: null }
    const file = path.resolve(path.dirname(cleanName(url)), decodeURIComponent(address))
    return { text: disk.read(file), file }
  }

  const transform = (given: string, code: string, more: Partial<Source> = {}): string => {
    try {
      if (!/[\\/.]/.test(given) && !/\bsource(Mapping)?URL=/.test(code) && !((control ?? readControl()) && hasPages)) return code
      if (MARKER.test(code) || (isLibrary(cleanName(given)) && !isBundle(cleanName(given)) && !names.has(path.posix.basename(cleanName(given)))) || !readControl()) return code
      const url = unlink(given)
      const file = cleanName(url)
      if (isLibrary(file) && !holdsOwn(file, code, Object.keys(control!.files))) return code
      const relative = inRepo(file)
      if (paused[0]) {
        if (relative && !isGenerated(relative)) note({ note: 'blind', language: 'js', why: MEASURED })
        if (relative && control!.files[relative]) unclear(relative, `ranyet did not look: ${MEASURED}.`)
        return code
      }
      const { text: map, file: mapFile } = readMap(url, code)
      if (relative && !isGenerated(relative)) note({ note: 'active', language: 'js' })
      const builtBefore = (source: string) => { try { return statSync(path.join(control!.root, source)).mtimeMs > statSync(mapFile ?? file).mtimeMs + 1000 } catch { return false } }
      const result = instrument({ url, code, map, ...more }, { control: control!, disk, isFresh, nextId: () => ++lastId, builtBefore })
      if (result.code === null && result.scripts.length) plain.add(hashText(code))
      for (const u of result.unclear) unclear(u.file, u.why, { ...(u.weak ? { unless: '' } : {}), ...(u.hash ? { hash: u.hash } : {}) })
      if (relative && map === null && !result.scripts.length) reportUnmapped(relative)
      // Last, so that an error above cannot leave a record of code that then runs without markers.
      for (const s of result.scripts) write({ t: 'script', script: scriptName(name, process.pid, s.id), runtime: 'node', file: s.file, text: s.text, marks: s.marks })
      if (result.code !== null && map === null) planted.set(file, result.code)
      return result.code ?? code
    } catch { return code }
  }
  /** A build without a source map may contain any of the changed files. */
  const reportUnmapped = (relative: string): void => {
    if (isBuildOutput(relative)) { note({ note: 'blind', language: 'js', why: `${relative} ran without a source map` }); return }
    const stem = relative.replace(/\.[^./]+$/, '')
    // Next.js runs `next.config.ts` under the name `next.config.compiled.js`, which is on no disk.
    const isMadeUp = disk.read(path.join(control!.root, relative)) === null
    for (const f of Object.keys(control!.files)) {
      const own = f.replace(/\.[^./]+$/, '')
      if (f !== relative && (own === stem || (isMadeUp && stem.startsWith(`${own}.`)))) unclear(f, `${relative} ran instead, without a source map`)
    }
  }

  /** Texts that a program could read and run itself, for example with `eval`: whole files, and scripts of pages. */
  let texts: { readonly stamp: number; readonly all: readonly { readonly file: string; readonly text: string }[] } = { stamp: -1, all: [] }
  const readable = (): typeof texts.all => {
    if (texts.stamp !== stamp && control) {
      texts = { stamp, all: Object.keys(control.files).filter((f) => isJs(f) || isPage(f)).flatMap((file) => {
        const text = normalizeText(disk.read(path.join(control!.root, file)) ?? '')
        return (isPage(file) ? scriptBlocks(file, text).map((b) => text.slice(b.from, b.to)) : [text]).map((t) => ({ file, text: t.trim() })).filter((t) => t.text.length >= 20)
      }) }
    }
    return texts.all
  }

  /** From now on code runs as it is, for a tool whose numbers markers would change. */
  const pause = (): void => { paused[0] = 1 }
  return { write, note, flush, readControl, readable, transform, unclear, inRepo, disk, pause, paused, codeOf: (name: string) => planted.get(cleanName(name)), isPlain: (code: string) => plain.has(hashText(code)), control: () => control }
}
