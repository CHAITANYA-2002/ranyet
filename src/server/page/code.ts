/** The files with their lines. */
import { total, type FileReport, type Row } from '../../engine/report.ts'
import { el, live, plural, post, toast } from './dom.ts'
import { isLeft } from './places.ts'

/** For this long a line shines after it ran. In the short view it stays that long before it goes. */
export const SHINE_MS = 2500
/** Lines shown around those that are left. */
const AROUND = 2

export interface View { /** Hide what is done. */ readonly short: boolean; /** The lights were cleared, and the page shows what ran since then. */ readonly marked: boolean; readonly now: number }

const shapes = new WeakMap<HTMLElement, string>()
const litSince = new Map<string, number>()
export const fileId = (path: string): string => `file-${path}`
export const rowOf = (path: string, line: number): HTMLTableRowElement | null => document.getElementById(fileId(path))?.querySelector(`tr[data-n="${line}"]`) ?? null

export function noteOf(f: FileReport, marked = false): string {
  const all = total(f.counts)
  if (marked && all && f.status !== 'unparsed') return `${f.hunks.flatMap((h) => h.rows).filter((r) => r.r).length} of ${all} ran since you cleared the lights`
  const { never, partial, unsure } = f.counts
  if (f.status === 'unparsed') return f.why ? `This file could not be read. ${f.why}` : 'Waiting for code that can be read. Is there a syntax error?'
  if (f.why && unsure === all && all) return `Cannot tell. ${f.why}`
  if (f.status === 'not-loaded' && never === all && all) return 'This file was never loaded.'
  const parts = [never && `${never} of ${all} never ran`, partial && `${partial}${never ? '' : ` of ${all}`} ran only in part`, unsure && `${unsure} could not be followed`].filter(Boolean)
  const text = !all ? 'Nothing here can run' : parts.length ? parts.join(', ') : 'Everything here ran'
  const old = f.old ? '. It was edited after it was loaded. Reload the page, or restart the server if it does not do that by itself' : ''
  return `${text}${f.why && unsure ? `. ${f.why}` : ''}${old}`
}

function notesOf(row: Row): HTMLElement[] {
  if (row.e) return [el('span', { className: 'note error' }, `Threw ${row.e}`)]
  if (row.s === 'partial' && !row.p?.length) return [el('span', { className: 'note' }, 'Only a part of this line ran')]
  if (row.s === 'unsure') return row.w ? [el('span', { className: 'note' }, row.w)] : []
  return row.u ? [el('span', { className: 'note' }, 'It ran, but ranyet cannot see which sides of the condition did')] : []
}

/** The state of a line in words, for those who do not see its colour. */
const SAID: Readonly<Record<string, string>> = { ran: 'ran', partial: 'ran only in part', never: 'never ran', unsure: 'cannot tell' }

/** The text of a line, with the parts that never ran marked in it. */
function textOf(row: Row): (Node | string)[] {
  if (!row.p?.length) return [row.t || ' ']
  let at = 0
  const parts = row.p.flatMap(([from, to]) => { const made = [row.t.slice(at, from), el('u', { title: 'This part never ran' }, row.t.slice(from, to))]; at = to; return made })
  return [...parts, row.t.slice(at)]
}

const classOf = (row: Row, { marked }: View, isNew: boolean): string => [
  row.k === 'add' ? row.s ?? 'neutral' : row.k, marked ? (row.r === 1 ? 'first' : row.r === 2 ? 'again' : 'before') : isNew ? 'first' : '', row.b ? 'earlier' : '',
].filter(Boolean).join(' ')

function buildRow(file: FileReport, row: Row): HTMLTableRowElement {
  const number = row.n === null ? '' : String(row.n)
  const cell = el('td', { className: 'num' })
  if (live && number) {
    // Hundreds of stops for the Tab key help nobody. N and P lead to the lines that matter, E opens them.
    const button = el('button', { type: 'button', title: 'Open in your editor', tabIndex: -1 }, number)
    button.onclick = () => openInEditor(file.path, row.n!)
    cell.append(button)
  } else cell.append(number)
  cell.append(el('span', { className: 'said' }))
  const tr = el('tr', {}, cell, el('td', { className: 'line' }))
  if (row.n !== null) tr.dataset.n = number
  return tr
}

export async function openInEditor(file: string, line: number): Promise<void> {
  const answer = await post('open', { file, line }).catch(() => null)
  if (!answer) toast('ranyet has stopped')
  else if (!answer.ok) toast(await answer.text())
}

/** Which rows the short view shows. */
function visible(file: FileReport, rows: readonly Row[], { short, marked, now }: View): boolean[] {
  if (!short) return rows.map(() => true)
  const stays = rows.map((r) => isLeft(r) || r.e !== undefined || (marked && r.r !== undefined) || (r.s !== undefined && now - (litSince.get(`${file.path}\n${r.n}\n${r.t}`) ?? 0) < SHINE_MS))
  return rows.map((_, i) => stays.slice(Math.max(0, i - AROUND), i + AROUND + 1).some(Boolean))
}

/** Notes when lines lit up. Returns true while some of them still shine. */
export function watchLights(files: readonly FileReport[], now: number, isFirst: boolean): boolean {
  let isShining = false
  const known = new Set<string>()
  for (const f of files) for (const r of f.hunks.flatMap((h) => h.rows)) {
    if (r.s !== 'ran' && r.s !== 'partial') continue
    const key = `${f.path}\n${r.n}\n${r.t}`
    known.add(key)
    if (!litSince.has(key)) litSince.set(key, isFirst || r.b ? 0 : now)
    if (now - litSince.get(key)! < SHINE_MS) isShining = true
  }
  for (const key of [...litSince.keys()]) if (!known.has(key)) litSince.delete(key)
  return isShining
}

export function renderFile(file: FileReport, view: View): HTMLElement {
  const id = fileId(file.path)
  const hunks = file.hunks.map((h) => ({ rows: h.rows, shown: visible(file, h.rows, view) }))
  const shape = JSON.stringify(hunks.map((h) => h.rows.map((r, i) => (h.shown[i] ? [r.k, r.n, r.t] : 0))))
  let section = document.getElementById(id)
  if (!section || shapes.get(section) !== shape) {
    const bodies: HTMLElement[] = []
    let hidden = 0
    hunks.forEach(({ rows, shown }, i) => {
      const body = el('tbody', { className: 'hunk' })
      // Lines that are left out on both sides of a gap are one fold.
      if (i && !hidden) bodies.push(el('tbody', {}, el('tr', { className: 'gap' }, el('td', { colSpan: 2 }))))
      const fold = () => { if (hidden) body.append(el('tr', { className: 'fold' }, el('td', { colSpan: 2 }, plural(hidden, 'other line')))); hidden = 0 }
      rows.forEach((row, r) => { if (!shown[r]) { hidden += 1; return } fold(); body.append(buildRow(file, row)) })
      if (i === hunks.length - 1) fold()
      bodies.push(body)
    })
    const code = el('div', { className: 'code', tabIndex: 0 }, el('table', {}, ...bodies))
    code.setAttribute('aria-label', `Changes in ${file.path}`)
    const fresh = el('section', { id, className: 'file' }, el('header', {}, el('h2', {}, file.path), el('p')), code)
    shapes.set(fresh, shape)
    // Whoever walks through the page with the keyboard stays on the same line.
    const line = section?.contains(document.activeElement) ? (document.activeElement as HTMLElement).closest('tr')?.dataset.n : undefined
    const old = [...section?.querySelectorAll<HTMLElement>('tr.here') ?? []].map((tr) => tr.dataset.n)
    section?.replaceWith(fresh)
    section = fresh
    for (const n of old) fresh.querySelector(`tr[data-n="${n}"]`)?.classList.add('here')
    if (line) (fresh.querySelector<HTMLElement>(`tr[data-n="${line}"] button`) ?? fresh.querySelector<HTMLElement>('.code'))?.focus({ preventScroll: true })
  }
  const note = noteOf(file, view.marked)
  const p = section.querySelector('header p')!
  if (p.textContent !== note) p.textContent = note
  section.classList.toggle('done', !file.counts.never && !file.counts.partial && !file.counts.unsure)
  const shownRows = hunks.flatMap((h) => h.rows.filter((_, i) => h.shown[i]))
  section.querySelectorAll<HTMLTableRowElement>('.hunk tr:not(.fold)').forEach((tr, i) => {
    const row = shownRows[i]!
    const name = classOf(row, view, view.now - (litSince.get(`${file.path}\n${row.n}\n${row.t}`) ?? 0) < SHINE_MS)
    const content = JSON.stringify([row.e, row.p, row.w, row.u, row.s === 'partial' || row.s === 'unsure'])
    if (tr.dataset.state !== name) {
      tr.dataset.state = name
      const said = row.s ? SAID[row.s] : ''
      tr.querySelector('.said')!.textContent = said ? `, ${said}` : ''
      tr.querySelector('button')?.setAttribute('aria-label', `Line ${row.n}${said ? `, ${said}` : ''}. Open in your editor`)
      tr.className = `${name}${tr.classList.contains('here') ? ' here' : ''}` }
    if (tr.dataset.content !== content) { tr.dataset.content = content; tr.cells[1]!.replaceChildren(...textOf(row), ...notesOf(row)) }
    tr.title = row.b ? 'Ran in an earlier run of ranyet, not in this one' : ''
  })
  return section
}
