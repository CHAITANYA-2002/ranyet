import fs from 'node:fs'
import path from 'node:path'
import { ask } from '../browser/local.ts'

const SETTLE_MS = 1200
/** For a text without any sign of a page, and for an error page, while a better one may still come. */
const PATIENCE_MS = 4000
const PATIENCE_ERROR_MS = 8000
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A plain "Hello World!" is sent as text/html as well, but only a real page has one of these. */
const PAGE = /<(!doctype|html|head|body|script|title|meta|link|h[1-6]|form|main|section|nav|div|ul|ol|table|p|a|button|img)\b/i

export interface Found { readonly url: string | null; readonly note: string | null }

/**
 * Finds the web page among the ports that the command opened. Each port is asked once for its front page
 * and never for anything else, because a request runs the user's code.
 */
export class PageFinder {
  private readonly asked = new Set<number>()
  /** Real pages, in the order in which they answered. */
  private readonly pages: string[] = []
  /** Answers that may be a page after all: error pages, and texts without any tag of a page. */
  private second: { url: string; since: number; ok: boolean; /** The front address of this server does not exist. */ missing: boolean } | null = null
  private readonly open: { port: number; since: number }[] = []
  private answered = 0
  private chosen: string | null = null

  constructor(private readonly isOver: () => boolean) {}

  /** A port that closes again soon belongs to a test, so it gets some time first. */
  add(port: number): void { if (!this.asked.has(port)) { this.asked.add(port); this.open.push({ port, since: Date.now() }) } }

  private async probe(port: number): Promise<void> {
    for (const [i, protocol] of (['http', 'https'] as const).entries()) {
      const url = `${protocol}://localhost:${port}/`
      try {
        const { status, type, encoded, body } = await ask(url, { timeout: 90_000, until: PAGE })
        // An https server answers plain http with an error, or not at all.
        if (i === 0 && status === 400) continue
        const html = /text\/html/.test(type)
        const ok = status < 300
        this.answered += 1
        if ((html && ok && (encoded || PAGE.test(body))) || (status >= 300 && status < 400)) this.pages.push(url)
        else if (html && (!this.second || (ok && !this.second.ok))) this.second = { url, since: this.second?.since ?? Date.now(), ok, missing: status === 404 }
        return
      } catch { /* no server, or not one for the web */ }
    }
  }

  private askWaiting(): void {
    for (const item of this.open.splice(0)) {
      if (Date.now() - item.since < SETTLE_MS) this.open.push(item)
      else void this.probe(item.port)
    }
  }

  async find(): Promise<Found> {
    while (!this.isOver()) {
      this.askWaiting()
      // Many APIs answer "not found" as a web page. The real one may still be starting.
      const late = this.second && !this.second.missing && Date.now() - this.second.since > (this.second.ok ? PATIENCE_MS : PATIENCE_ERROR_MS) ? this.second.url : null
      this.chosen = this.pages[0] ?? late
      if (this.chosen) return { url: this.chosen, note: null }
      await wait(150)
    }
    return { url: null, note: null }
  }

  /** Goes on asking new ports after the page was found, and names every other page. */
  async further(tell: (url: string) => void): Promise<void> {
    const told = new Set([this.chosen])
    while (!this.isOver()) {
      this.askWaiting()
      for (const url of this.pages) if (!told.has(url)) { told.add(url); tell(url) }
      await wait(150)
    }
  }

  /** What to tell the user when nothing was found, if anything. */
  hint(): string | null {
    if (this.chosen || this.pages.length || (this.second && !this.second.missing)) return null
    return this.answered ? `${this.second ? this.second.url : 'your server'} has no front page, so no browser was opened. Requests from anywhere are followed. If there is a page, add --url with its address.` : null
  }
}

/** Programs that start another one. The name that tells what a command does comes after them. */
const STARTER = /^(npm|npx|pnpm|pnpx|yarn|bunx?|node|nodejs|deno|python[\d.]*|py|uv|uvx|poetry|pipenv|pdm|hatch|rye|coverage|manage\.py|tsx|ts-node|babel-node|nodemon|dotenv|cross-env|env|sh|bash|zsh|cmd|make|just|task|nx|turbo|lerna|ng|go|cargo|dotnet|rails|react-scripts|craco|vue-cli-service|run|run-script|exec|x|dlx|workspace)$/
/** Options of those programs that are followed by a value. */
const VALUED = /^(-w|--workspace|-F|--filter|-C|--cwd|--dir|--prefix|-p|--package|-r|--require|--import|--loader|--env-file|-e|-c|-X|-W)$/
const DRIVER = /^(playwright|cypress|puppeteer|webdriver|webdriverio|wdio|testcafe|nightwatch|selenium|codeceptjs|e2e)$/
const TEST = /^(test|tests|vitest|jest|pytest|mocha|ava|unittest|karma|jasmine|tox|nox)$/

/** Name of the program or script that this simple command is about. Folder names say nothing, except for packages. */
function subject(words: readonly string[]): string | null {
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!.replace(/\\/g, '/').replace(/^["']|["']$/g, '')
    if (word === '--test') return 'test'
    if (VALUED.test(word)) i += 1
    if (/^-|^\/\w$|^\w+=/.test(word)) continue
    const installed = /.*node_modules\/((?:@[^/]+\/)?[^./][^/]*)\//.exec(word)?.[1]
    const name = installed ?? path.posix.basename(word).replace(/\.(exe|cmd|bat|ps1)$/i, '')
    if (!STARTER.test(name)) return name
    if (name === 'workspace') i += 1
  }
  return null
}

const parts = (name: string): string[] => name.toLowerCase().split(/[^a-z0-9]+/)

/** Text of the package script that a command such as "npm run e2e" starts. */
function scriptText(words: readonly string[], cwd: string): string {
  if (!/^(npm|pnpm|yarn|bun)$/.test(path.basename(words[0] ?? '').replace(/\.(exe|cmd)$/i, ''))) return ''
  try {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }
    return String(scripts?.[subject(words) ?? ''] ?? '')
  } catch { return '' }
}

export interface TestRun { /** The word that gave it away. */ readonly word: string; /** It opens browsers of its own, which ranyet does not follow. */ readonly drives: boolean }

/** Whether a command runs tests. Their servers must not get requests from ranyet. */
export function testRun(command: readonly string[], cwd: string): TestRun | null {
  const shell = /^(.*[\\/])?(sh|bash|zsh|cmd)(\.exe)?$/i.test(command[0] ?? '') && /^(-\w*c|\/c)$/i.test(command[1] ?? '')
  const line = shell ? command.slice(2).join(' ') : command.length === 1 && !fs.existsSync(path.resolve(cwd, command[0]!)) ? command[0]! : null
  const words = line === null ? command : line.trim().split(/\s+/)
  const simple = words.reduce<string[][]>((all, w) => (/^(&&?|\|\|?|;)$/.test(w) ? [...all, []] : [...all.slice(0, -1), [...all.at(-1)!, w]]), [[]])
  const names = simple.flatMap((c) => parts(subject(c) ?? ''))
  const driver = [...names, ...simple.flatMap((c) => parts(scriptText(c, cwd)))].find((p) => DRIVER.test(p))
  const word = driver ?? names.find((p) => TEST.test(p)) ?? simple.map(subject).find((n) => n === 't')
  return word ? { word, drives: driver !== undefined } : null
}
