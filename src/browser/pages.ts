import path from 'node:path'
import { isPage, scriptBlocks, type Block } from '../analyze/scripts.ts'
import { plantInto, type Result, type Script, type Target, type Tools, type Trace, type Unclear } from '../instrument/instrument.ts'
import { cleanName } from '../instrument/names.ts'
import { signed } from '../instrument/plant.ts'
import { lineAt, lineStarts, normalizeText } from '../text.ts'

/** Room for the markers of all scripts of a page. With more of them, some only report more often than needed. The size also tells the reporter that it is in a page. */
export const PAGE_MARKS = 65_536

const WHY = {
  twins: 'The same script stands in several places, and it is not certain which of them ran.',
  changed: 'The server changed this script while it sent the page.',
}

/** A script of a page in the repository. */
interface Place { readonly file: string; readonly text: string; readonly block: Block }

const plain = (text: string): string => normalizeText(text).trim()
const linesOf = (text: string): string[] => normalizeText(text).split('\n').map((l) => l.trim()).filter((l) => l.length > 2)
/** Where servers put their values: `{{ name }}`, `{% if x %}`, `<%= x %>`, `<?php ... ?>`, `@model.Name`. */
const VALUE = /\{\{[^]*?\}\}|\{%[^]*?%\}|\{#[^]*?#\}|<%[^]*?%>|<\?[^]*?(?:\?>|$)|\[\[[^]*?\]\]|@\w[\w.]*(?:\([^)]*\))?/g

/** Whether an address can stand for this page: `/about`, `/about.html`, `/` for `index.html`. */
export function isNamed(url: string, file: string): boolean {
  const name = cleanName(url).replace(/^\/+/, '').toLowerCase()
  const all = [name, `${name}.html`, `${name}${name && !name.endsWith('/') ? '/' : ''}index.html`]
  return all.some((n) => file.toLowerCase() === n || file.toLowerCase().endsWith(`/${n}`))
}

/** Whether a script that was sent can come from this one in the repository, after the server filled in its values. */
export function canComeFrom(sent: string, own: string): boolean {
  if (plain(sent) === plain(own)) return true
  const parts = own.split(VALUE).flatMap(linesOf)
  const text = normalizeText(sent)
  const found = parts.filter((p) => text.includes(p)).length
  // With values in it, a single line that is left of the script is a sign. Without them a server had no reason to change it.
  return parts.length ? found > parts.length / 3 || (own.search(VALUE) >= 0 && found > 0) : own.search(VALUE) >= 0
}

/** How much two texts have in common, apart from their scripts. 1: the same lines. */
function likeness(place: Place, html: string): number {
  const rowsOf = (text: string) => new Set(scriptBlocks('x.html', text).reduceRight((t, b) => t.slice(0, b.from) + t.slice(b.to), text).split(VALUE).flatMap(linesOf))
  const [own, sent] = [rowsOf(place.text), rowsOf(html)]
  const shared = [...own].filter((l) => sent.has(l)).length
  return shared / Math.max(1, own.size + sent.size - shared)
}

/**
 * Plants markers into the scripts that are written into a page. A server can send any file under any address,
 * so it is the text of a script that tells where it comes from. `pages` are all pages of the repository, and
 * `isAll` is false when there are more of them than could be read.
 */
export function instrumentPage(url: string, html: string, pages: readonly string[], isAll: boolean, tools: Tools): Result {
  const { control, disk } = tools
  const changed = Object.keys(control.files).filter(isPage)
  const own = scriptBlocks('x.html', html)
  const nothing: Result = { code: null, scripts: [], unclear: [], traces: new Map() }
  if (!changed.length || !own.length) return nothing

  const whole = plain(html)
  const places = [...new Set([...changed, ...pages])].flatMap((file): Place[] => {
    const raw = disk.read(path.join(control.root, file))
    if (raw === null) return []
    const text = normalizeText(raw)
    return scriptBlocks(file, text).map((block) => ({ file, text, block }))
  })
  const codeOf = (p: Place) => plain(p.text.slice(p.block.from, p.block.to))
  const unclear: Unclear[] = []
  const doubt = (file: string, why: string) => { if (control.files[file] && !unclear.some((u) => u.file === file)) unclear.push({ file, why, hash: control.files[file]!.hash }) }

  /** The page that was sent, among those that hold the same script. A fitting name alone is no proof. */
  const choose = (all: readonly Place[]): string | null => {
    const files = [...new Set(all.map((p) => p.file))]
    const equal = files.filter((f) => plain(all.find((p) => p.file === f)!.text) === whole)
    if (equal.length === 1) return equal[0]!
    if (files.length === 1 && isAll) return files[0]!
    // The page that holds more of the scripts that were sent, or else the one whose text is much closer.
    const ranked = files.map((file) => ({ file, held: new Set(places.filter((p) => p.file === file).map(codeOf).filter((c) => codes.includes(c))).size, like: likeness(all.find((p) => p.file === file)!, html) }))
    for (const [key, margin] of [['held', 1], ['like', 0.25]] as const) {
      const [best, next] = ranked.toSorted((x, y) => y[key] - x[key])
      if (isAll && !equal.length && best && next && best[key] - next[key] >= margin && best.like >= 0.3) return best.file
    }
    // An address with the whole name of a page is as good as proof, when nothing speaks for another one. `/` fits every index.html.
    const named = ranked.filter((r) => /\.html?$/i.test(cleanName(url)) && isNamed(url, r.file))
    if (isAll && named.length === 1 && named[0]!.like >= Math.max(...ranked.map((r) => r.like))) return named[0]!.file
    files.forEach((f) => doubt(f, WHY.twins))
    return null
  }

  const codes = own.map((block) => plain(html.slice(block.from, block.to)))
  const targets = new Array<Place | null>(own.length).fill(null)
  for (const code of new Set(codes)) {
    const copies = codes.flatMap((c, i) => (c === code ? [i] : []))
    const same = places.filter((p) => codeOf(p) === code)
    const file = same.length ? choose(same) : null
    const mine = same.filter((p) => p.file === file)
    // Sent more often than it is written: a loop, and all copies speak for the one script.
    if (mine.length === 1 || mine.length === copies.length) copies.forEach((at, i) => { targets[at] = mine[mine.length === 1 ? 0 : i] ?? null })
    else if (file) doubt(file, WHY.twins)
  }
  // Servers fill in values, and tools rewrite a little. Then the lines no longer belong together for sure.
  const others = own.filter((_, i) => !places.some((p) => codeOf(p) === codes[i])).map((b) => html.slice(b.from, b.to))
  for (const p of places) if (control.files[p.file] && !targets.includes(p) && others.some((sent) => canComeFrom(sent, p.text.slice(p.block.from, p.block.to)))) doubt(p.file, WHY.changed)
  const isClear = (file: string) => !unclear.some((u) => u.file === file)

  // All scripts of one page report under the same id, so that they are judged together.
  const scripts = new Map<string, Script>()
  const parts: string[] = []
  const traces: { readonly from: number; readonly to: number; readonly trace: Trace }[] = []
  let done = 0
  let line = 1
  let col = 0
  const put = (text: string) => {
    parts.push(text)
    const breaks = text.split('\n')
    line += breaks.length - 1
    col = breaks.length > 1 ? breaks.at(-1)!.length : col + text.length
  }
  own.forEach((block, i) => {
    const place = targets[i]
    if (!place || !control.files[place.file] || !isClear(place.file)) return
    const code = html.slice(block.from, block.to)
    const known = scripts.get(place.file)
    const id = known?.id ?? tools.nextId()
    const target: Target = { file: place.file, text: place.text, locate: locateIn(code, place) }
    const planted = plantInto(`x.${block.kind}`, code, [target], { ...tools, nextId: () => id }, false, { from: known?.marks.length ?? 0, size: PAGE_MARKS })
    if ('why' in planted) { doubt(place.file, planted.why); return }
    scripts.set(place.file, { id, file: place.file, text: place.text, marks: [...(known?.marks ?? []), ...planted.scripts[0]!.marks] })
    if (planted.body === null) return
    put(html.slice(done, block.from))
    const [first, lead] = [line, col]
    // The reporter stands between the same signs as the markers, so that the page itself never sees it.
    put(planted.body.slice(0, planted.tail) + signed(planted.body.slice(planted.tail)))
    done = block.to
    traces.push({ from: first, to: line, trace: (l, c) => planted.trace(l - first + 1, l === first ? c - lead : c) })
  })
  put(html.slice(done))
  const trace: Trace = (l, c) => traces.find((t) => l >= t.from && l <= t.to)?.trace(l, c) ?? null
  return { code: done ? parts.join('') : null, scripts: [...scripts.values()], unclear, traces: done ? new Map([[url, trace]]) : new Map() }
}

/** Where a place in the script that was sent stands in the file. Both have the same text, apart from blanks around it. */
function locateIn(code: string, { text, block }: Place): Target['locate'] {
  const [a, b] = [code.replace(/\r\n?/g, '\n'), text.slice(block.from, block.to)]
  const [skipA, skipB] = [a.length - a.trimStart().length, b.length - b.trimStart().length]
  const [rowsA, rowsB] = [lineStarts(a), lineStarts(text)]
  const end = a.trimEnd().length
  return (line, col) => {
    const at = (rowsA[line - 1] ?? Infinity) + col
    if (at < skipA || at > end) return null
    const offset = block.from + skipB + at - skipA
    const row = lineAt(rowsB, offset)
    return { line: row, col: offset - rowsB[row - 1]!, same: true }
  }
}
