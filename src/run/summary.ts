import { errorsIn, halfLines, headline, neverBlocks, skippedCode, total, unreadFiles, type Report } from '../engine/report.ts'

const MAX_BLOCKS = 12
const MAX_LINES = 8
const MAX_FILES = 8
const MAX_PARTS = 3
const MAX_WIDTH = 160

export interface SummaryOptions { readonly color: boolean; /** What to compare with when nothing is uncommitted. */ readonly older?: string | null; readonly staged?: boolean }

/** What the terminal shows when the command ends. */
export function summary(report: Report, { color, older, staged }: SummaryOptions): string {
  const paint = (code: string) => (text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text)
  const [bold, dim, red, yellow] = [paint('1'), paint('2'), paint('31'), paint('33')]
  const { counts } = report
  if (!report.files.length) {
    if (staged) return 'ranyet: nothing is staged. Run "git add" first, or leave out --staged.'
    return `ranyet: nothing has changed since the last commit.${older ? ` To look at committed work, add --base ${older} before your command.` : ''}`
  }
  const few = (list: readonly string[], most: number, what: string) => [...list.slice(0, most), ...(list.length > most ? [dim(`  and ${list.length - most} more${what}`)] : [])]
  const short = (text: string) => (text.length > MAX_WIDTH ? `${text.slice(0, MAX_WIDTH)}…` : text)
  const print = (parts: readonly (readonly string[])[]) => `\n${parts.filter((p) => p.length).map((p) => p.join('\n')).join('\n\n')}`

  const skipped = skippedCode(report)
  const unread = unreadFiles(report)
  const others = [
    unread.some((f) => !f.why) ? ['Could not be read, is there a syntax error?', ...few(unread.filter((f) => !f.why).map((f) => `  ${f.path}`), MAX_FILES, ' files')] : [],
    unread.some((f) => f.why) ? ['Could not be read', ...few(unread.filter((f) => f.why).map((f) => `  ${f.path}  ${dim(f.why!)}`), MAX_FILES, ' files')] : [],
    skipped.some((f) => !f.why) ? ['Other languages, not checked', ...few(skipped.filter((f) => !f.why).map((f) => `  ${f.path}`), MAX_FILES, ' files')] : [],
    skipped.some((f) => f.why) ? ['Not checked', ...few(skipped.filter((f) => f.why).map((f) => `  ${f.path}  ${dim(f.why!)}`), MAX_FILES, ' files')] : [],
  ]
  if (!total(counts)) return print([[`ranyet: ${bold(skipped.length || unread.length ? 'there is no answer for these changes.' : 'none of the changed lines can run.')}`], ...others])

  const rows = report.files.flatMap((f) => f.hunks.flatMap((h) => h.rows).map((row) => ({ file: f.path, row })))
  const errors = errorsIn(report).map((e) => `  ${yellow(`${e.file}:${e.line}`)}  threw ${e.message}`)
  const unloaded = report.files.filter((f) => f.status === 'not-loaded' && f.counts.never && f.counts.never === total(f.counts)).map((f) => f.path)
  const never = neverBlocks(report).filter((b) => !unloaded.includes(b.file)).map((b) => {
    const width = String(b.end).length
    const line = (n: number, text: string) => `${String(n).padStart(width)} | ${short(text)}`
    // The line above that decides about them shows what to try next. Its number and the missing sign say that it ran.
    const above = b.inside && !/^\s*(import|class|namespace|module|interface)\b/.test(b.inside.text) ? [dim(`      ${line(b.inside.line, b.inside.text)}`), ...(b.inside.line < b.start - 1 ? [dim(`      ${' '.repeat(width)} | ...`)] : [])] : []
    const more = b.text.length > MAX_LINES ? [dim(`      and ${b.text.length - MAX_LINES} more lines`)] : []
    return [`  ${red(`${b.file}:${b.start}`)}`, ...above, ...b.text.slice(0, MAX_LINES).map((t, i) => `    ${red('>')} ${line(b.start + i, t)}`), ...more].join('\n')
  })
  const halves = halfLines(report).map((h) => [
    `  ${yellow(`${h.file}:${h.line}`)}  ${short(h.text.trim())}`, ...h.never.slice(0, MAX_PARTS).map((n) => `      this part never ran: ${short(n)}`),
  ].join('\n'))
  const doubtful = report.files.filter((f) => f.why && f.counts.unsure).map((f) => `  ${f.path}  ${dim(f.why!)}`)
  const odd = rows.filter(({ row }) => row.s === 'unsure' && row.w).map(({ file, row }) => `  ${file}:${row.n}  ${dim(row.w!)}`)
  const blurred = rows.filter(({ row }) => row.u).length
  const notes = [
    report.before ? `${report.before} other ${report.before === 1 ? 'line' : 'lines'} ran in an earlier run, but not in this one. To start over, add --fresh.` : '',
    blurred ? `${blurred === 1 ? 'One line' : `${blurred} lines`} with a condition ran, but not every side of it can be seen: inside of an assert, or in a Python before 3.11.` : '',
    report.unused ? `${report.unused === 1 ? 'One other file' : `${report.unused} other files`} in this folder ${report.unused === 1 ? 'was' : 'were'} not used.` : '',
  ].filter(Boolean).map((t) => dim(t))
  return print([
    [`ranyet: ${bold(headline(report))}`, ...notes],
    errors, ...few(never, MAX_BLOCKS, ' places').map((s) => [s]),
    halves.length ? ['Ran only in part', ...few(halves, MAX_BLOCKS, ' lines')] : [],
    unloaded.length ? [`Never loaded (${unloaded.length} ${unloaded.length === 1 ? 'file' : 'files'})`, ...few(unloaded.map((f) => `  ${f}`), MAX_FILES, '')] : [],
    doubtful.length || odd.length ? ['Cannot tell', ...few([...doubtful, ...odd], MAX_FILES, '')] : [],
    ...others,
  ])
}
