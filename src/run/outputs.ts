/** The result for other programs: JSON, Markdown, lcov, and notes on a pull request in GitHub Actions. */
import fs from 'node:fs'
import { errorsIn, halfLines, headline, neverBlocks, skippedCode, unreadFiles, type Report } from '../engine/report.ts'
import { publicCommand } from '../server/html.ts'

/** Lines without an answer, together where they follow each other and have the same reason. */
function unsureRanges(report: Report): { file: string; start: number; end: number; why: string }[] {
  return report.files.flatMap((f) => {
    const found: { file: string; start: number; end: number; why: string }[] = []
    for (const row of f.hunks.flatMap((h) => h.rows)) {
      if (row.s !== 'unsure') continue
      const [last, why] = [found.at(-1), row.w ?? f.why ?? 'Unknown.']
      if (last && last.why === why && row.n! - last.end <= 2) last.end = row.n!
      else found.push({ file: f.path, start: row.n!, end: row.n!, why })
    }
    return found
  })
}

/** Everything that matters comes first and in plain words. `files` holds the whole diff, as the live page gets it. */
export function toJson(report: Report): string {
  const { files, counts, ...about } = report
  return JSON.stringify({
    ...about, command: publicCommand(report.command), summary: headline(report), counts,
    never: neverBlocks(report).map(({ file, start, end, text, inside }) => ({ file, start, end, text, inside })),
    partial: halfLines(report), unsure: unsureRanges(report), errors: errorsIn(report), notRead: unreadFiles(report), notFollowed: skippedCode(report), files,
  }, null, 2)
}

const fence = (text: string): string => '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)))
const LANGUAGE: Readonly<Record<string, string>> = { mjs: 'js', cjs: 'js', mts: 'ts', cts: 'ts' }
const MAX_BLOCKS = 30

export function toMarkdown(report: Report): string {
  const block = (file: string, where: string, text: string) => {
    const end = file.split('.').at(-1)!
    return `\`${file}:${where}\`\n\n${fence(text)}${LANGUAGE[end] ?? end}\n${text}\n${fence(text)}`
  }
  const flat = (rows: readonly string[]) => { const by = Math.min(...rows.filter((r) => r.trim()).map((r) => r.search(/\S/))); return rows.map((r) => r.slice(by)).join('\n') }
  const never = neverBlocks(report).map((b) => block(b.file, b.end > b.start ? `${b.start}-${b.end}` : String(b.start), flat(b.text)))
  const half = halfLines(report).map((h) => `- \`${h.file}:${h.line}\`${h.never.length ? ` this part never ran: ${h.never.map((n) => `\`\`${n.includes('`') ? ` ${n} ` : n}\`\``).join(', ')}` : ''}`)
  const unsure = unsureRanges(report).map((u) => `- \`${u.file}:${u.start}${u.end > u.start ? `-${u.end}` : ''}\` ${u.why}`)
  const some = (list: readonly string[], join: string) => [...list.slice(0, MAX_BLOCKS), ...(list.length > MAX_BLOCKS ? [`and ${list.length - MAX_BLOCKS} more`] : [])].join(join)
  const errors = errorsIn(report).map((e) => `- \`${e.file}:${e.line}\` ${e.message.replace(/[\\`*_<>[\]|]/g, '\\$&')}`)
  return [
    `**${headline(report)}**`, `Seen while running \`${publicCommand(report.command)}\` with [ranyet](https://github.com/CHAITANYA-2002/ranyet).`,
    errors.length ? `#### Ended with an error\n\n${some(errors, '\n')}` : '', unreadFiles(report).length ? `#### Could not be read\n\n${some(unreadFiles(report).map((f) => `- \`${f.path}\` ${f.why ?? 'Perhaps because of a syntax error.'}`), '\n')}` : '',
    never.length ? `#### Never ran\n\n${some(never, '\n\n')}` : '', half.length ? `#### Ran only in part\n\n${some(half, '\n')}` : '', unsure.length ? `#### Cannot tell\n\n${some(unsure, '\n')}` : '',
    skippedCode(report).length ? `#### Not checked\n\n${some(skippedCode(report).map((f) => `- \`${f.path}\`${f.why ? ` ${f.why}` : ''}`), '\n')}` : '',
  ].filter(Boolean).join('\n\n') + '\n'
}

/** Only changed lines are in it, so the share it shows is that of the change. Lines without an answer are left out. */
export function toLcov(report: Report): string {
  return report.files.flatMap((f) => {
    const rows = f.hunks.flatMap((h) => h.rows).filter((r) => r.s && r.s !== 'unsure')
    if (!rows.length) return []
    const half = rows.filter((r) => r.s === 'partial')
    return [
      'TN:', `SF:${f.path}`, ...half.flatMap((r) => [`BRDA:${r.n},0,0,1`, `BRDA:${r.n},0,1,0`]), ...(half.length ? [`BRF:${half.length * 2}`, `BRH:${half.length}`] : []),
      ...rows.map((r) => `DA:${r.n},${r.s === 'never' ? 0 : 1}`), `LF:${rows.length}`, `LH:${rows.filter((r) => r.s !== 'never').length}`, 'end_of_record',
    ]
  }).join('\n') + '\n'
}

const escape = (text: string): string => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
const property = (text: string): string => escape(text).replace(/:/g, '%3A').replace(/,/g, '%2C')
/** GitHub shows ten notes of a step at most. */
const MAX_NOTES = 10

/** Notes that GitHub shows on the lines of a pull request. */
export function toAnnotations(report: Report): string[] {
  const never = neverBlocks(report).map((b) => `::warning file=${property(b.file)},line=${b.start},endLine=${b.end},title=Never ran::${escape(b.end > b.start ? 'These lines never ran.' : 'This line never ran.')}`)
  const half = halfLines(report).map((h) => `::notice file=${property(h.file)},line=${h.line},title=Ran only in part::${escape(h.never.length ? `Never ran: ${h.never.join(' , ')}` : 'A part of this line never ran.')}`)
  return [...never.slice(0, MAX_NOTES), ...half.slice(0, MAX_NOTES)]
}

/** Adds the result to the summary page of a GitHub job. */
export function addToSummary(file: string, report: Report): void {
  try { fs.appendFileSync(file, `### ranyet\n\n${toMarkdown(report)}\n`) } catch { /* the notes are enough */ }
}
