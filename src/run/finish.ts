/** Everything that happens with a finished result: files, notes on GitHub, and the answer of --check. */
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { headline, skippedCode, unreadFiles, type Report } from '../engine/report.ts'
import { pageHtml } from '../server/html.ts'
import { CHECK_FAILED, type Args } from './args.ts'
import { replaceFile, writeFile } from './home.ts'
import { addToSummary, toAnnotations, toJson, toLcov, toMarkdown } from './outputs.ts'

type Say = (text: string) => void

function openFile(file: string): void {
  const [program, ...options] = process.platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler'] : process.platform === 'darwin' ? ['open'] : ['xdg-open']
  spawn(program!, [...options, file], { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => { /* the path is on the screen */ }).unref()
}

/** Writes what was asked for. `reportFile`: where the page goes when nobody asked for another place. */
export async function deliver(report: Report, args: Args, reportFile: string | null, say: Say): Promise<void> {
  // A pipe takes long texts bit by bit, and ranyet ends soon after this.
  if (args.json === '-') await new Promise<void>((resolve) => { process.stdout.write(`${toJson(report)}\n`, () => resolve()) })
  else if (args.json) { replaceFile(args.json, toJson(report)); say(`JSON: ${args.json}`) }
  if (args.md) say(`Markdown: ${writeFile(args.md, toMarkdown(report))}`)
  if (args.lcov) say(`lcov: ${writeFile(args.lcov, toLcov(report))}`)
  // Last, because nobody asked for the page in the home folder, and that folder can be full or closed.
  if (report.files.length && (args.html ?? reportFile)) {
    try {
      const file = writeFile(args.html ?? reportFile!, pageHtml({ report }))
      say(`\nReport: ${pathToFileURL(file).href}`)
      if (args.open) openFile(file)
    } catch (error) {
      if (args.html) throw error
      say(`\nranyet: the report could not be saved. ${(error as Error).message}`)
    }
  }
  if (process.env.GITHUB_ACTIONS === 'true' && report.files.length) {
    for (const line of toAnnotations(report)) say(line)
    if (process.env.GITHUB_STEP_SUMMARY) addToSummary(process.env.GITHUB_STEP_SUMMARY, report)
  }
}

/** Why --check fails, or null when it does not. */
export function verdictOfCheck(report: Report, check: Args['check']): string | null {
  const { never, partial, unsure } = report.counts
  if (!check) return null
  if (never) return headline(report)
  if (check !== 'strict') return null
  // Files in languages that ranyet does not know are no failure, but code that it could have followed is.
  const left = skippedCode(report).filter((f) => f.why)
  if (partial + unsure + unreadFiles(report).length) return headline(report)
  return left.length ? `${left.map((f) => f.path).join(', ')}: not checked. ${left[0]!.why}` : null
}
export { CHECK_FAILED }
