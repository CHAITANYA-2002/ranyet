export interface Args {
  readonly command: readonly string[]; readonly base?: string; readonly url?: string; readonly browser: boolean; readonly port: number
  readonly json?: string; readonly html?: string; readonly md?: string; readonly lcov?: string
  /** `never`: a changed line that never ran is a failure. `strict`: also one that ran only in part or could not be followed. */
  readonly check: 'never' | 'strict' | null
  readonly staged: boolean; readonly fresh: boolean; readonly open: boolean
  /** Only show what earlier runs found out. */
  readonly status: boolean
  readonly help: boolean; readonly version: boolean
}

/** Exit code for a failed --check, so that it cannot be mistaken for a failure of the command itself. */
export const CHECK_FAILED = 3

export const HELP = `See which lines of your git diff actually ran.

  ranyet [options] <your command>

  ranyet npm run dev       open the app, click around, watch lines light up
  ranyet solution.py       run a Python, JavaScript or TypeScript file
  ranyet index.html        open a web page that has no server
  ranyet npm test          works with test runs too
  ranyet status            what has run so far, without running anything

What counts
  --base <ref>     compare with a branch or commit instead of the last commit
  --staged         only what you are about to commit
  --fresh          forget what ran in earlier runs

Results
  --check          end with exit code ${CHECK_FAILED} when a changed line never ran
  --strict         like --check, also for lines that ran only in part or
                   could not be followed
  --json <file>    the result as JSON, "-" for standard output
  --md <file>      the result as Markdown, for a pull request
  --lcov <file>    for Codecov and editor extensions such as Coverage Gutters
  --html <file>    where to save the report page
  --open           open the report page at the end

Browser
  --url <address>  address of your app, if ranyet does not find it by itself
  --no-browser     do not open a browser, only follow Node and Python
  --port <number>  port of the live page (default: any free one)

  -h, --help       show this help
  -v, --version    show the version

Everything stays on your computer.`

const WITH_VALUE = new Set(['--base', '--url', '--port', '--json', '--html', '--md', '--lcov'])
const FLAGS = new Set(['--no-browser', '--check', '--strict', '--staged', '--fresh', '--open', '-h', '--help', '-v', '--version'])
/** Options that people put behind their command by mistake. Few other programs have them. */
const MISPLACED = /^--(base|no-browser|staged|fresh|check|strict|md|lcov)(=|$)/

/** Options go before the command. Everything after the first other word belongs to the command. */
export function parseArgs(argv: readonly string[]): Args {
  const values = new Map<string, string>()
  const flags = new Set<string>()
  let status = false
  let i = 0
  for (; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') { i++; break }
    if (arg === 'status' && !status) { status = true; continue }
    if (!arg.startsWith('-')) break
    const [name, inline] = arg.split(/=(.*)/s) as [string, string | undefined]
    if (WITH_VALUE.has(name)) {
      const value = inline ?? argv[++i]
      if (value === undefined) throw new Error(`${name} needs a value. See ranyet --help.`)
      values.set(name, value)
    } else if (FLAGS.has(arg)) flags.add(arg)
    else throw new Error(`ranyet does not know the option ${arg}. Options for your own command go after it. See ranyet --help.`)
  }
  if (status && i < argv.length) throw new Error(`"ranyet status" takes no command, but got "${argv[i]}". To run a program called "status", write: ranyet -- status`)
  const port = Number(values.get('--port') ?? 0)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be a number between 0 and 65535.')
  const url = values.get('--url')
  if (url !== undefined && !/^https?:\/\/./.test(url)) throw new Error('--url must start with http:// or https://. For a page without a server, write: ranyet index.html')
  return {
    command: argv.slice(i), base: values.get('--base'), url, port, json: values.get('--json'), html: values.get('--html'), md: values.get('--md'), lcov: values.get('--lcov'),
    check: flags.has('--strict') ? 'strict' : flags.has('--check') ? 'never' : null, staged: flags.has('--staged'), fresh: flags.has('--fresh'), open: flags.has('--open'), status,
    browser: !flags.has('--no-browser'), help: flags.has('-h') || flags.has('--help'), version: flags.has('-v') || flags.has('--version'),
  }
}

/** An option of ranyet that stands behind the command, where ranyet does not see it. */
export const misplaced = (command: readonly string[]): string | null => command.slice(1).find((w) => MISPLACED.test(w)) ?? null
