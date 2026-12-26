export interface Args {
  readonly command: readonly string[]; readonly base?: string; readonly url?: string; readonly browser: boolean; readonly port: number
  readonly json?: string; readonly html?: string; readonly help: boolean; readonly version: boolean
}

export const HELP = `See which lines of your git diff actually ran.

  ranyet [options] <your command>

Examples
  ranyet npm run dev            open the app, click around, watch lines light up
  ranyet node script.js         run once, then list the lines that never ran
  ranyet python solution.py
  ranyet npm test               works with test runs too

Options
  --base <ref>     compare with a branch or commit instead of the last commit
  --url <address>  address of your app, if ranyet does not find it by itself
  --no-browser     do not open a browser, only follow Node and Python
  --port <number>  port of the ranyet page (default: any free one)
  --json <file>    also write the result as JSON, for scripts and coding agents
  --html <file>    where to save the report page
  -h, --help       show this help
  -v, --version    show the version

Everything stays on your computer.`

const WITH_VALUE = new Set(['--base', '--url', '--port', '--json', '--html'])

/** Options go before the command. Everything after the first other word belongs to the command. */
export function parseArgs(argv: readonly string[]): Args {
  const values = new Map<string, string>()
  const flags = new Set<string>()
  let i = 0
  for (; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') { i++; break }
    if (!arg.startsWith('-')) break
    const [name, inline] = arg.split(/=(.*)/s) as [string, string | undefined]
    if (WITH_VALUE.has(name)) {
      const value = inline ?? argv[++i]
      if (value === undefined) throw new Error(`${name} needs a value. See ranyet --help.`)
      values.set(name, value)
    } else if (['--no-browser', '-h', '--help', '-v', '--version'].includes(arg)) flags.add(arg)
    else throw new Error(`ranyet does not know the option ${arg}. Options for your own command go after it. See ranyet --help.`)
  }
  const port = Number(values.get('--port') ?? 0)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be a number between 0 and 65535.')
  const url = values.get('--url')
  if (url !== undefined && !/^https?:\/\/./.test(url)) throw new Error('--url must start with http:// or https://')
  return {
    command: argv.slice(i), base: values.get('--base'), url, port, json: values.get('--json'), html: values.get('--html'),
    browser: !flags.has('--no-browser'), help: flags.has('-h') || flags.has('--help'), version: flags.has('-v') || flags.has('--version'),
  }
}
