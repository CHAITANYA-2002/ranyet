/**
 * Runs any project under ranyet in a hidden browser and prints every changed line with its verdict.
 *   node --import tsx scripts/try.ts --cwd <repo> --url <address> [--do "<page script>"]... -- <command>
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Session } from '../src/run/session.ts'

const argv = process.argv.slice(2)
const split = argv.indexOf('--')
const options = argv.slice(0, split)
const values = (name: string) => options.flatMap((o, i) => (o === name ? [options[i + 1]!] : []))
const cwd = path.resolve(values('--cwd')[0] ?? '.')
const url = values('--url')[0]!
const quiet = options.includes('--summary')
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

const session = await Session.open({ cwd, command: argv.slice(split + 1) })
let out = ''
let over = false
void session.start((c) => { out += c }).then(() => { over = true }, (e) => { out += e; over = true })
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-prof-'))
try {
  const began = Date.now()
  let up = false
  while (!up && !over && Date.now() - began < 45_000) {
    up = await fetch(url, { signal: AbortSignal.timeout(30_000) }).then((r) => r.status < 500, () => false)
    if (!up) await pause(300)
  }
  if (!up) throw new Error(`No answer from ${url}\n${out.slice(-3000)}`)
  console.log(`server ready after ${Date.now() - began} ms`)
  const { cdp, tracker } = await session.openBrowser(url, null, { profile, headless: true })
  const sessionId = await tracker.pageSession(new URL(url).host)
  const evaluate = async (expression: string) => {
    const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId)
    return r.exceptionDetails ? `error: ${r.exceptionDetails.exception?.description?.split('\n')[0]}` : r.result?.value
  }
  const opened = Date.now()
  while (Date.now() - opened < 20_000 && (await evaluate('document.readyState')) !== 'complete') await pause(100)
  console.log(`page complete after ${Date.now() - opened} ms`)
  await pause(2000)
  for (const script of values('--do')) {
    console.log('do:', script, '=>', await evaluate(script))
    await pause(1500)
  }
} catch (error) {
  console.log(String((error as Error).message))
}
const letters: Record<string, string> = { ran: 'R', partial: 'P', never: 'N', unsure: 'U' }
const report = session.report()
for (const f of report.files) {
  console.log(`== ${f.path} [${f.status}] ${f.runtimes.join('+')} ${JSON.stringify(f.counts)}`)
  if (quiet || f.status === 'unsupported') continue
  for (const r of f.hunks.flatMap((h) => h.rows)) if (r.k === 'add') console.log(`${String(r.n).padStart(4)} ${r.s ? letters[r.s] : '.'} ${r.t}${r.e ? `   <- threw ${r.e}` : ''}`)
}
console.log('TOTAL', JSON.stringify(report.counts))
await session.close()
fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
process.exit(0)
