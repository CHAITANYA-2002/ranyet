import { headline, neverText, total, type FileReport, type Report } from '../../engine/report.ts'
import { fileId, noteOf, openInEditor, renderFile, rowOf, SHINE_MS, watchLights, type View } from './code.ts'
import { $, address, cut, el, isLasting, live, namesOf, plural, post, toast } from './dom.ts'
import { createNews, type News, type Spot } from './news.ts'
import { isLeft, placesIn, step, type Place } from './places.ts'

let report: Report | null = null
let isShort = false
let isFollowing = false
let isStopped = false
/** After clearing the lights, the epoch whose fresh results are on show. 0 shows everything. */
let focus = 0
let here: Place | null = null
let places: readonly Place[] = []
let order: readonly string[] = []
let news: News = { lit: [], error: null }
let shineTimer = 0
let streetShape = ''
let names: ReadonlyMap<string, string> = new Map()
const readNews = createNews()
/** Files that ranyet cannot read at the moment. Nothing is known about them, so the page never calls the work done. */
const unread = (): number => report?.files.filter((f) => f.status === 'unparsed').length ?? 0
const isMarked = (r: Report): boolean => r.epoch > 1 && focus === r.epoch

function verdict(r: Report): string {
  const all = r.files.length ? headline(r).replace(/\.$/, '') : 'No changes yet'
  if (isStopped) return `Stopped. ${all}`
  if (!r.files.length) return all
  if (!isMarked(r)) return all
  const rows = r.files.flatMap((f) => f.hunks).flatMap((h) => h.rows)
  const [first, again] = [rows.filter((row) => row.r === 1).length, rows.filter((row) => row.r === 2).length]
  if (!first && !again) return 'Lights cleared. Now click something in your app'
  return [first && `${plural(first, 'line')} ran for the first time`, again && (first ? `${again} ran again` : `${plural(again, 'line')} ran again, nothing new`)].filter(Boolean).join(', ')
}

/** Large files share windows, so a building never grows past the top of the page. */
function panes(file: FileReport, marked: boolean): string[] {
  const rows = file.hunks.flatMap((h) => h.rows).filter((row) => row.s)
  const size = Math.max(1, Math.ceil(rows.length / 96))
  return Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => {
    const group = rows.slice(i * size, (i + 1) * size)
    const has = (s: string) => group.some((r) => r.s === s)
    const state = has('never') || has('partial') ? (has('ran') || has('partial') ? 'partial' : 'never') : has('unsure') ? 'unsure' : 'ran'
    return ['pane', state, group.some((r) => r.e) ? 'error' : '', marked && !group.some((r) => r.r) ? 'before' : ''].filter(Boolean).join(' ')
  })
}

/** One building for each file, one window for each changed line. */
function renderStreet(files: readonly FileReport[], marked: boolean): void {
  const street = $('street')
  const all = files.filter((f) => total(f.counts))
  const windows = all.map((f) => panes(f, marked))
  const shape = JSON.stringify(all.map((f, i) => [f.path, names.get(f.path), windows[i]!.length]))
  if (streetShape !== shape) {
    streetShape = shape
    street.replaceChildren(...all.map((f, i) => {
      const count = windows[i]!.length
      const house = el('span', { className: 'house' }, ...windows[i]!.map(() => el('i')))
      house.style.setProperty('--cols', String(count > 60 ? 8 : count > 24 ? 6 : count > 8 ? 4 : 2))
      const button = el('button', { className: 'building', type: 'button', title: f.path }, house, el('span', { className: 'name' }, cut(names.get(f.path)!, 18)))
      button.onclick = () => showFile(f.path)
      return el('li', {}, button)
    }))
  }
  all.forEach((f, i) => {
    const button = street.children[i]!.firstElementChild!
    button.setAttribute('aria-label', `${f.path}: ${noteOf(f, marked)}`)
    windows[i]!.forEach((name, p) => { const pane = button.firstElementChild!.children[p]!; if (pane.className !== name) pane.className = name })
  })
}

function showFile(path: string): void {
  // The short view leaves out files that are done.
  if (!document.getElementById(fileId(path)) || $(fileId(path)).hidden) setShort(false)
  document.getElementById(fileId(path))?.scrollIntoView({ block: 'start' })
}

/** `byItself`: nobody asked for it at this moment, so the view stays as it is. */
function showSpot({ file, line }: Spot, byItself = false): void {
  if (!byItself && (!rowOf(file, line) || $(fileId(file)).hidden)) setShort(false)
  const row = rowOf(file, line)
  row?.scrollIntoView({ block: 'center' })
  document.querySelectorAll('tr.here').forEach((tr) => tr.classList.remove('here'))
  row?.classList.add('here')
}

function go(by: 1 | -1): void {
  const next = step(places, order, here, by)
  if (!next) { toast(unread() ? 'Nothing is left in the files that ranyet could read.' : 'Nothing is left. Everything that can run has run.'); return }
  here = next
  showSpot(next)
  for (let n = next.line; n <= next.end; n++) rowOf(next.file, n)?.classList.add('here')
  rowOf(next.file, next.line)?.querySelector('button')?.focus({ preventScroll: true })
  renderPosition()
}

function renderPosition(): void {
  const at = here ? places.findIndex((p) => p.file === here!.file && p.line <= here!.line && p.end >= here!.line) : -1
  $('position').textContent = !places.length ? (unread() ? `${plural(unread(), 'file')} not read` : 'Nothing left') : at < 0 ? `${plural(places.length, 'place')} left` : `${at + 1} of ${places.length} left`
  for (const id of ['prev', 'next']) $<HTMLButtonElement>(id).disabled = !places.length
}

const spotLink = (spot: Spot, text: string, className = 'spot'): HTMLElement => { const b = el('button', { type: 'button', className }, text); b.onclick = () => showSpot(spot); return b }

function renderNews(): void {
  const { lit, error } = news
  const byFile = [...new Set(lit.map((s) => s.file))].map((file) => [file, lit.filter((s) => s.file === file)] as const)
  const links = byFile.slice(0, 2).flatMap(([file, spots], i) => [...(i ? [', '] : []), spotLink(spots[0]!, `${cut(names.get(file) ?? file, 40)}:${spots.slice(0, 2).map((s) => s.line).join(', ')}`)])
  const more = lit.length - byFile.slice(0, 2).reduce((n, [, spots]) => n + Math.min(2, spots.length), 0)
  $('news').replaceChildren(
    ...(error ? [spotLink(error, `${cut(names.get(error.file) ?? error.file, 40)}:${error.line} threw ${error.message}`, 'spot error')] : []),
    ...(lit.length ? [el('span', {}, 'Just ran: ', ...links, more > 0 ? ` and ${more} more` : '')] : []),
  )
}

const save = (): void => { if (live && !isStopped) location.href = address('report') }
const action = (text: string, run: () => void): HTMLElement => { const b = el('button', { type: 'button', className: 'inline' }, text); b.onclick = run; return b }

function renderAbout(r: Report): void {
  if (isStopped) {
    $('about').textContent = `This page does not change any more. ${isLasting ? 'It goes on by itself when ranyet runs again with the same --port.' : 'Start ranyet again and open the new address. With --port 5599 the page would go on by itself.'}`
    return
  }
  const since = r.base !== 'HEAD' ? `compared with ${r.base}` : r.moved || !live ? `since commit ${r.commit}` : `since the last commit (${r.commit})`
  const day = new Date(r.time).toLocaleString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })
  const command = el('code', {}, r.command)
  const others = r.unused ? ` ${plural(r.unused, 'other file')} in this folder ${r.unused === 1 ? 'was' : 'were'} not used.` : ''
  $('about').replaceChildren(
    ...(isMarked(r) ? [action('Show all lights again', () => { focus = 0; render(r) }), '. '] : []),
    r.repository ? 'Changes in ' : 'All lines in ', el('code', {}, r.repo), ...(r.repository ? [` ${since}`] : []),
    ...(!r.command ? [] : live ? [r.running ? ', watching ' : ', seen while running ', command] : [', seen while running ', command, ` on ${day}`]), '.',
    ...(live && r.moved ? [' You have committed since then. ', action('Start from the new commit', () => void post('rebase')), '.'] : []),
    ...(r.before ? [` ${plural(r.before, 'line')} ran in an earlier run, but not in this one. `, ...(live ? [action('Forget earlier runs', () => void post('forget')), '.'] : [])] : []),
    others, ...(live ? [' ', action('Save this as a report', save), '.'] : []),
  )
}

function render(r: Report): void {
  const isFirst = !report
  if (r.epoch !== report?.epoch) focus = live ? r.epoch : 0
  report = r
  const now = Date.now()
  const marked = isMarked(r)
  const view: View = { short: isShort, marked, now }
  const followed = r.files.filter((f) => f.status !== 'unsupported')
  names = namesOf(followed.map((f) => f.path))
  const isShining = watchLights(followed, now, isFirst)
  const left = (f: FileReport) => f.counts.never * 1000 + f.counts.partial + f.counts.unsure
  const files = isShort ? followed.toSorted((a, b) => left(b) - left(a)) : followed
  order = files.map((f) => f.path)
  places = placesIn(r, order)
  news = readNews(r, now)

  document.body.classList.toggle('marked', marked)
  document.title = `${isStopped ? 'Stopped, ' : ''}${news.error ? 'Error, ' : ''}${r.counts.never ? `${r.counts.never} never ran, ` : ''}${r.repo}`
  const words = verdict(r)
  if ($('verdict').textContent !== words) $('verdict').textContent = words
  renderAbout(r)
  renderStreet(followed, marked)
  renderNews()
  renderPosition()

  const main = $('files')
  const sections = files.map((f) => {
    const section = renderFile(f, view)
    section.hidden = isShort && f.status !== 'unparsed' && !f.hunks.some((h) => h.rows.some((row) => isLeft(row) || row.e || (marked && row.r))) && !section.querySelector('.hunk tr:not(.fold)')
    return section
  })
  if (main.children.length !== sections.length || sections.some((s, i) => main.children[i] !== s)) main.replaceChildren(...sections)
  $('done').hidden = !isShort || sections.some((s) => !s.hidden) || !followed.length
  $('empty').hidden = r.files.length > 0
  const others = r.files.filter((f) => f.status === 'unsupported')
  $('others').hidden = !others.length
  $('others-title').textContent = `${plural(others.length, 'changed file')} not followed`
  $('others-list').replaceChildren(...others.map((f) => el('li', {}, f.why ? `${f.path}. ${f.why}` : f.path)))
  $<HTMLButtonElement>('copy').disabled = !r.counts.never && !r.counts.partial
  if (isFollowing && !isFirst && news.lit.length && now - lastFollowed > 1200) { lastFollowed = now; showSpot(news.lit[0]!, true) }
  // Lines that shine now go calm in a moment, and the short view then lets them go.
  clearTimeout(shineTimer)
  if (isShining) shineTimer = window.setTimeout(() => { if (report) render(report) }, SHINE_MS + 50)
}
let lastFollowed = 0

function setShort(on: boolean): void { isShort = on; $<HTMLInputElement>('short').checked = on; if (report) render(report) }
function setFollow(on: boolean): void { isFollowing = on; $<HTMLInputElement>('follow').checked = on }
async function copy(): Promise<void> {
  if (!report) return
  try { await navigator.clipboard.writeText(neverText(report)); toast('Copied the lines that never ran') } catch { toast('The browser blocked copying. Click the page and try again.') }
}
const clear = (): void => { if (live && !isStopped) void post('mark') }
const keys = $<HTMLDialogElement>('keys')

const KEYS: Readonly<Record<string, () => void>> = {
  n: () => go(1), j: () => go(1), p: () => go(-1), k: () => go(-1), c: clear, l: () => setShort(!isShort), f: () => setFollow(!isFollowing), y: () => void copy(), '?': () => keys.showModal(),
  e: () => { if (live && here) void openInEditor(here.file, here.line) },
}
addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || keys.open || (e.target instanceof HTMLInputElement && e.target.type !== 'checkbox')) return
  const run = KEYS[e.key.toLowerCase()]
  if (run) { e.preventDefault(); run() }
})
$('prev').onclick = () => go(-1)
$('next').onclick = () => go(1)
$('short').onchange = (e) => setShort((e.target as HTMLInputElement).checked)
$('follow').onchange = (e) => setFollow((e.target as HTMLInputElement).checked)
$('copy').onclick = () => void copy()
$('help').onclick = () => keys.showModal()

// Headings stop below the bar, whose height depends on the width of the window.
new ResizeObserver(([bar]) => document.documentElement.style.setProperty('--bar', `${Math.ceil(bar!.borderBoxSize[0]!.blockSize)}px`)).observe($('bar'))

if (live) {
  $('mark').onclick = clear
  const source = new EventSource(address('events'))
  const setStopped = (stopped: boolean) => {
    isStopped = stopped
    document.body.classList.toggle('stopped', stopped)
    $<HTMLButtonElement>('mark').disabled = stopped
    if (report) render(report)
  }
  source.onmessage = (e) => { if (isStopped) setStopped(false); render(JSON.parse(e.data as string) as Report) }
  source.onerror = () => setStopped(true)
} else {
  document.body.classList.add('saved')
  render(JSON.parse($('report').textContent!) as Report)
}
