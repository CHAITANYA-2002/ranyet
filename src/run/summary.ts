import { neverBlocks, total, type Report } from '../engine/report.ts'

const MAX_BLOCKS = 12
const MAX_LINES = 8
const MAX_FILES = 8

/** What the terminal shows when the command ends. */
export function summary(report: Report, color: boolean, base: string | null = 'main'): string {
  const paint = (code: string) => (text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text)
  const [bold, dim, red, yellow] = [paint('1'), paint('2'), paint('31'), paint('33')]
  const { counts } = report
  const all = total(counts)
  if (!report.files.length) return `ranyet: nothing has changed since the last commit.${base ? ` To look at committed work, add --base ${base} before your command.` : ''}`
  const unread = report.files.filter((f) => f.status === 'unparsed').map((f) => `  ${f.path}  ${dim('could not be read, is there a syntax error?')}`)
  if (!all) return ['', `ranyet: none of the changed lines can run.`, ...unread].join('\n')
  const doubtful = report.files.filter((f) => f.why && f.counts.unsure)
  const unloaded = new Set(report.files.filter((f) => f.status === 'not-loaded' && f.counts.never).map((f) => f.path))
  const blocks = neverBlocks(report).filter((b) => !unloaded.has(b.file))
  const headline = counts.never ? bold(`${counts.never} of ${all} changed lines never ran.`)
    : counts.unsure === all ? bold(`Cannot tell whether the ${all} changed lines ran.`) : bold(`All ${all - counts.unsure} changed lines that could be followed ran.`)
  const notes = [counts.partial && `${counts.partial} ran only in part`, counts.unsure && counts.unsure < all && `${counts.unsure} could not be followed`].filter(Boolean)
  const errors = report.files.flatMap((f) => f.hunks.flatMap((h) => h.rows).filter((r) => r.e).map((r) => `  ${yellow(`${f.path}:${r.n}`)}  threw ${r.e}`))
  const shown = blocks.slice(0, MAX_BLOCKS).map((b) => {
    const more = b.text.length > MAX_LINES ? [dim(`      and ${b.text.length - MAX_LINES} more lines`)] : []
    return [`  ${red(`${b.file}:${b.start}`)}`, ...b.text.slice(0, MAX_LINES).map((t) => `      ${t}`), ...more].join('\n')
  })
  const rest = blocks.length > MAX_BLOCKS ? [dim(`  and ${blocks.length - MAX_BLOCKS} more places`)] : []
  const few = (list: readonly string[]) => [...list.slice(0, MAX_FILES), ...(list.length > MAX_FILES ? [dim(`  and ${list.length - MAX_FILES} more`)] : [])]
  const parts = [
    [`ranyet: ${headline}${notes.length ? ` ${dim(`${notes.join(', ')}.`)}` : ''}`],
    errors, ...shown.map((s) => [s]), rest,
    unloaded.size ? [`Never loaded (${unloaded.size} ${unloaded.size === 1 ? 'file' : 'files'})`, ...few([...unloaded].map((f) => `  ${f}`))] : [],
    doubtful.length ? ['Cannot tell', ...few(doubtful.map((f) => `  ${f.path}  ${dim(f.why!)}`))] : [],
    unread,
  ].filter((p) => p.length)
  return `\n${parts.map((p) => p.join('\n')).join('\n\n')}`
}
