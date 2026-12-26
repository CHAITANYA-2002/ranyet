import { neverBlocks, neverText, total, type FileReport, type Report, type Row } from '../../engine/report.ts'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]) => {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children)
  return node
}
const token = document.documentElement.dataset.token ?? ''
const live = token !== ''
const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`

let report: Report | null = null
let onlyNever = false
/** After clearing the lights, the epoch whose fresh results are on show. 0 shows everything. */
let focus = 0
const isFocused = (r: Report) => r.epoch > 1 && focus === r.epoch
let toastTimer = 0
const shapes = new Map<string, string>()

function toast(message: string): void {
  $('toast').textContent = message
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => { $('toast').textContent = '' }, 3500)
}
const post = (route: string, body: object = {}) => fetch(route, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ranyet-token': token }, body: JSON.stringify(body) })

function verdictText(r: Report): string {
  const all = total(r.counts)
  if (!r.files.length) return 'No changed files yet'
  if (!all) return 'No changed lines that can run'
  if (isFocused(r)) {
    const recent = r.files.flatMap((f) => f.hunks).flatMap((h) => h.rows).filter((row) => row.r).length
    return recent ? `${plural(recent, 'changed line')} ran since you cleared the lights` : 'Lights cleared. Click something in your app.'
  }
  if (r.counts.never) return `${r.counts.never} of ${plural(all, 'changed line')} never ran`
  return r.counts.unsure ? `${plural(r.counts.unsure, 'changed line')} could not be followed, the rest ran` : `All ${plural(all, 'changed line')} ran`
}

const classOf = (row: Row) => [row.k === 'add' ? row.s ?? 'neutral' : row.k, row.r ? 'recent' : ''].filter(Boolean).join(' ')
const paneRows = (f: FileReport) => f.hunks.flatMap((h) => h.rows).filter((row) => row.s)

/** Large files share windows, so a building never grows past the top of the page. */
function panes(file: FileReport): string[] {
  const rows = paneRows(file)
  const size = Math.max(1, Math.ceil(rows.length / 96))
  return Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => {
    const group = rows.slice(i * size, (i + 1) * size)
    const has = (s: string) => group.some((r) => r.s === s)
    const state = has('never') || has('partial') ? (has('ran') || has('partial') ? 'partial' : 'never') : has('unsure') ? 'unsure' : 'ran'
    return `pane ${state}${group.some((r) => r.e) ? ' error' : ''}${group.some((r) => r.r) ? ' recent' : ''}`
  })
}

function renderStreet(r: Report): void {
  const street = $('street')
  const files = r.files.filter((f) => total(f.counts))
  const shape = JSON.stringify(files.map((f) => [f.path, panes(f).length]))
  if (shapes.get('street') !== shape) {
    shapes.set('street', shape)
    street.replaceChildren(...files.map((f) => {
      const windows = panes(f)
      const button = el('button', { className: 'building', type: 'button', title: f.path }, ...windows.map(() => el('span')))
      button.style.setProperty('--cols', String(windows.length > 60 ? 8 : windows.length > 24 ? 6 : windows.length > 8 ? 4 : 2))
      button.onclick = () => document.getElementById(`file-${f.path}`)?.scrollIntoView({ block: 'start' })
      return el('li', {}, button)
    }))
  }
  files.forEach((f, i) => {
    const button = street.children[i]!.firstElementChild as HTMLElement
    button.setAttribute('aria-label', `${f.path}: ${f.counts.never} of ${total(f.counts)} changed lines never ran`)
    panes(f).forEach((name, p) => { const pane = button.children[p]!; if (pane.className !== name) pane.className = name })
  })
}

function fileNote(f: FileReport): string {
  if (f.status === 'unparsed') return 'Cannot be read right now. Is there a syntax error?'
  if (f.status === 'not-loaded') return 'This file was never loaded.'
  if (f.why && f.counts.unsure === total(f.counts)) return `Cannot tell. ${f.why}`
  const parts = [f.counts.never ? `${f.counts.never} of ${total(f.counts)} never ran` : total(f.counts) ? 'Everything here ran' : 'Nothing here can run']
  if (f.counts.unsure) parts.push(`${f.counts.unsure} could not be followed`)
  return parts.join(', ') + (f.why && f.counts.unsure ? `. ${f.why}` : '')
}

function noteFor(row: Row): HTMLElement[] {
  if (row.e) return [el('span', { className: 'note error' }, `Threw ${row.e}`)]
  if (row.s === 'partial') return [el('span', { className: 'note' }, 'Only part of this line ran')]
  return row.s === 'unsure' ? [el('span', { className: 'note' }, 'ranyet cannot tell whether this ran')] : []
}

function buildRow(file: FileReport, row: Row): HTMLTableRowElement {
  const number = row.n === null ? '' : String(row.n)
  const cell = el('td', { className: 'num' })
  if (live && number) {
    const button = el('button', { type: 'button', title: 'Open in your editor' }, number)
    button.onclick = async () => { const r = await post('open', { file: file.path, line: row.n }); if (!r.ok) toast(await r.text()) }
    cell.append(button)
  } else cell.append(number)
  return el('tr', {}, cell, el('td', { className: 'line' }))
}

function renderFile(file: FileReport): HTMLElement {
  const id = `file-${file.path}`
  const shape = JSON.stringify([file.hunks.map((h) => h.rows.map((r) => [r.k, r.n, r.t]))])
  let section = document.getElementById(id)
  if (!section || shapes.get(id) !== shape) {
    shapes.set(id, shape)
    const table = el('table', {}, ...file.hunks.flatMap((h, i) => [
      ...(i ? [el('tbody', {}, el('tr', { className: 'gap' }, el('td', { colSpan: 2 })))] : []), el('tbody', { className: 'hunk' }, ...h.rows.map((r) => buildRow(file, r))),
    ]))
    const fresh = el('section', { id, className: 'file' }, el('header', {}, el('h2', {}, file.path), el('p')), el('div', { className: 'code', tabIndex: 0 }, table))
    fresh.lastElementChild!.setAttribute('aria-label', `Changes in ${file.path}`)
    section?.replaceWith(fresh)
    section = fresh
  }
  section.querySelector('header p')!.textContent = fileNote(file)
  const rows = section.querySelectorAll<HTMLTableRowElement>('.hunk tr')
  file.hunks.flatMap((h) => h.rows).forEach((row, i) => {
    const tr = rows[i]!
    const key = `${classOf(row)}|${row.e ?? ''}`
    if (tr.dataset.key === key) return
    tr.dataset.key = key
    tr.className = classOf(row)
    tr.cells[1]!.replaceChildren(row.t || ' ', ...noteFor(row))
  })
  section.hidden = onlyNever && !file.counts.never
  return section
}

function render(r: Report): void {
  if (r.epoch !== report?.epoch) focus = live ? r.epoch : 0
  report = r
  document.body.classList.toggle('marked', isFocused(r))
  document.title = r.counts.never ? `${r.counts.never} never ran, ${r.repo}` : `${r.repo}, ranyet`
  $('verdict').textContent = verdictText(r)
  $('about').replaceChildren('Changes in ', el('code', {}, r.repo), r.base === 'HEAD' ? ' since the last commit' : ` compared with ${r.base}`, r.running ? ', watching ' : ', recorded from ', el('code', {}, r.command))
  $('all').hidden = !isFocused(r)
  renderStreet(r)
  const shown = r.files.filter((f) => f.status !== 'unsupported')
  const others = r.files.filter((f) => f.status === 'unsupported')
  const main = $('files')
  const sections = shown.map(renderFile)
  if (main.children.length !== sections.length || sections.some((s, i) => main.children[i] !== s)) main.replaceChildren(...sections)
  $('empty').hidden = r.files.length > 0
  $('others').hidden = !others.length
  $('others-title').textContent = `${plural(others.length, 'changed file')} not followed`
  $('others-list').replaceChildren(...others.map((f) => el('li', {}, f.path)))
  $<HTMLButtonElement>('copy').disabled = !neverBlocks(r).length
}

$('only').onchange = (e) => { onlyNever = (e.target as HTMLInputElement).checked; if (report) render(report) }
$('copy').onclick = async () => {
  if (!report) return
  try { await navigator.clipboard.writeText(neverText(report)); toast('Copied the lines that never ran') } catch { toast('The browser blocked copying. Click the page and try again.') }
}
if (live) {
  $('mark').onclick = () => void post('mark')
  $('all').onclick = () => { focus = 0; if (report) render(report) }
  $('save').onclick = () => { location.href = `report?token=${token}` }
  const source = new EventSource(`events?token=${token}`)
  source.onmessage = (e) => render(JSON.parse(e.data) as Report)
  source.onerror = () => { if (report) $('about').textContent = 'ranyet has stopped. These are the last results.' }
} else {
  $('mark').hidden = true
  $('save').hidden = true
  render(JSON.parse($('report').textContent!) as Report)
}
