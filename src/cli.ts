import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { DIST } from './paths.ts'
import { CHECK_FAILED, HELP, parseArgs, type Args } from './run/args.ts'
import { SERVE } from './run/direct.ts'
import { deliver, verdictOfCheck } from './run/finish.ts'
import { follow } from './run/follow.ts'
import { memoryOf } from './run/home.ts'
import { serve } from './run/serve.ts'
import { readStatus } from './run/status.ts'
import { suggestCommands } from './run/suggest.ts'
import { summary } from './run/summary.ts'
import { publicCommand } from './server/html.ts'

const say = (text: string) => { try { process.stderr.write(`${text}\n`) } catch { /* nobody is reading */ } }
const color = !!process.stderr.isTTY && !process.env.NO_COLOR
/** What people have to type in front of a command here. */
const OWN = process.env.npm_command === 'exec' ? 'npx ranyet' : 'ranyet'

const ago = (time: string): string => {
  const minutes = Math.round((Date.now() - Date.parse(time)) / 60_000)
  const say = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'} ago`
  return minutes < 1 ? 'just now' : minutes < 60 ? say(minutes, 'minute') : minutes < 2880 ? say(Math.round(minutes / 60), 'hour') : say(Math.round(minutes / 1440), 'day')
}

async function status(args: Args): Promise<number> {
  const { report, memory, older } = await readStatus(process.cwd(), { base: args.base, staged: args.staged, memoryOf })
  if (!report.files.length) say(summary(report, { color, older, staged: args.staged }))
  else if (!memory.runs) say(`ranyet: no run is remembered for this folder yet. Put ranyet in front of your command first, for example: ${OWN} ${suggestCommands(process.cwd())[0] ?? 'npm run dev'}`)
  else say(`ranyet: ${memory.runs === 1 ? 'from one run' : `from ${memory.runs} runs`}, the last one ${ago(memory.last!.time)}: ${publicCommand(memory.last!.command)}\n${summary(report, { color })}`)
  await deliver(report, args, null, say)
  const failure = verdictOfCheck(report, args.check)
  if (failure) say(`\nranyet: check failed. ${failure}`)
  return failure ? CHECK_FAILED : 0
}

/** No command was given: offers one that fits the folder. Null when the user has to type it again. */
async function ask(): Promise<string | null> {
  const ideas = suggestCommands(process.cwd())
  if (!ideas.length) { console.log(HELP.replace(/\branyet(?= (\[|npm|solution|index|status))/g, OWN)); return null }
  const isAsking = process.stdin.isTTY && process.stderr.isTTY
  const intro = `ranyet shows which lines of your git diff actually ran.\nPut it in front of the command you already use. In this folder, try:\n\n${ideas.map((idea, i) => `  ${isAsking && ideas.length > 1 ? `${i + 1}  ` : ''}${OWN} ${idea}`).join('\n')}\n`
  if (!isAsking) { console.log(`${intro}\nAll options: ${OWN} --help`); return null }
  say(intro)
  const input = readline.createInterface({ input: process.stdin, output: process.stderr })
  input.once('SIGINT', () => process.exit(130))
  try {
    const typed = (await input.question(`Press Enter to start ${ideas.length > 1 ? 'the first one, or type a number or' : 'it, or type'} another command: `)).trim().replace(/^(npx )?ranyet /, '')
    return !typed ? ideas[0]! : ideas[Number(typed) - 1] ?? typed
  } finally { input.close() }
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  if (argv[0] === SERVE) {
    process.on('SIGINT', () => process.exit(0))
    console.log(`Serving ${path.basename(argv[1]!)} at ${(await serve(argv[1]!, argv[2])).url}`)
    return new Promise(() => { /* until it is stopped */ })
  }
  const args = parseArgs(argv)
  if (args.version) { console.log((JSON.parse(fs.readFileSync(path.join(DIST, '..', 'package.json'), 'utf8')) as { version: string }).version); return 0 }
  if (args.help) { console.log(HELP); return 0 }
  if (args.status) return status(args)
  if (args.command.length) return follow(args, say)
  const typed = await ask()
  if (typed === null) return 2
  // One word is a program or a file. A line goes to the shell, as if it had been typed there.
  return follow({ ...args, command: [typed.replace(/^"([^"]*)"$/, '$1')] }, say)
}

main().then((code) => process.exit(code), (error: Error) => { say(`ranyet: ${error.message}`); process.exit(1) })
