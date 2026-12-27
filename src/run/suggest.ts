/** Help for people who do not know what to type, or who typed something slightly wrong. */
import fs from 'node:fs'
import path from 'node:path'

const PROGRAM = /\.(py|[cm]?[jt]s|tsx)$/i
const list = (folder: string): string[] => { try { return fs.readdirSync(folder, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name) } catch { return [] } }
const isOwn = (name: string): boolean => PROGRAM.test(name) && !/config|^\.|\.d\.[cm]?ts$|^test_|_test\.py$|\.(test|spec)\.|^(setup|conftest|__init__)\.py$/i.test(name)
const quoted = (name: string): string => (/\s/.test(name) ? `"${name}"` : name)

interface Manifest { readonly scripts?: Record<string, unknown>; readonly main?: unknown }
function manifest(cwd: string): Manifest {
  try { return JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as Manifest } catch { return {} }
}
/** What `npm init` writes when nobody chose anything. */
const isPlaceholder = (script: unknown): boolean => typeof script === 'string' && /no test specified/.test(script)
/** Scripts that a page of this folder loads run in the browser, not in Node. */
const loadedByPages = (cwd: string, files: readonly string[]): Set<string> => new Set(files.filter((f) => /\.html?$/i.test(f)).flatMap((f) => {
  try { return [...fs.readFileSync(path.join(cwd, f), 'utf8').matchAll(/<script\b[^>]*\bsrc\s*=\s*["']?(?:\.\/)?([^"'\s>]+)/gi)].map((m) => m[1]!) } catch { return [] }
}))

/** Commands that people most likely want in this folder, best first, without the word ranyet. */
export function suggestCommands(cwd: string): string[] {
  const files = list(cwd)
  const has = (name: string) => files.includes(name)
  const { scripts = {}, main } = manifest(cwd)
  const names = ['dev', 'start', 'serve', 'develop', 'watch', 'test'].filter((name) => typeof scripts[name] === 'string' && !isPlaceholder(scripts[name]))
  const manager = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lock') || has('bun.lockb') ? 'npm run' : 'npm run'
  const ideas = names.slice(0, 1).map((name) => `${manager} ${name}`)
  if (has('manage.py')) ideas.push('python manage.py runserver')
  const page = has('index.html') ? 'index.html' : files.find((f) => /\.html?$/i.test(f))
  if (!names.length && page) ideas.push(quoted(page))
  const inPages = loadedByPages(cwd, files)
  const own = files.filter((f) => isOwn(f) && !inPages.has(f) && f !== 'manage.py')
  const first = [typeof main === 'string' ? path.posix.normalize(main) : '', 'main.py', 'app.py', 'index.js', 'main.js', 'server.js', 'app.js', 'index.ts', 'main.ts'].find((f) => own.includes(f))
  if (!names.length) ideas.push(...[...new Set([...(first ? [first] : []), ...own])].slice(0, 3).map(quoted))
  return ideas.slice(0, 3)
}

/** Number of letters that must change to get from one word to the other. Two swapped letters count once. */
export function distance(a: string, b: string): number {
  const rows = [Array.from({ length: b.length + 1 }, (_, i) => i)]
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      const swap = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1] ? rows[i - 2]![j - 2]! + 1 : Infinity
      row.push(Math.min(rows[i - 1]![j]! + 1, row[j - 1]! + 1, rows[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1), swap))
    }
    rows.push(row)
  }
  return rows[a.length]![b.length]!
}
export function nearest(word: string, among: readonly string[]): string | null {
  const [best] = among.map((name) => ({ name, far: distance(word.toLowerCase(), name.toLowerCase()) })).sort((a, b) => a.far - b.far)
  return best && best.far <= Math.max(1, Math.floor(word.length / 3)) ? best.name : null
}

const PROGRAMS = ['python', 'python3', 'node', 'npm', 'npx', 'pnpm', 'yarn', 'pytest', 'uvicorn', 'flask', 'tsx', 'vite', 'next']
const or = (name: string | null, more = ''): string => (name ? ` Did you mean ${more}${name}?` : '')

/** What is wrong with a program name that does not exist. */
export const unknownProgram = (name: string): string => `there is no program called "${name}".${PROGRAMS.includes(name) ? ' Is it installed?' : or(nearest(name, PROGRAMS))}`

/** A mistake in a command that ended before any code ran, if one can be named for sure. */
export function mistakeIn(command: readonly string[], cwd: string): string | null {
  const words = command.length === 1 ? command[0]!.trim().split(/\s+/) : command
  const program = path.basename(words[0] ?? '').replace(/\.(exe|cmd|bat)$/i, '')
  const rest = words.slice(1)
  if (/^(npm|pnpm|yarn)$/.test(program)) {
    const at = rest[0] === 'run' || rest[0] === 'run-script' ? 1 : program === 'npm' ? -1 : 0
    const name = at < 0 ? undefined : rest[at]
    const { scripts } = manifest(cwd)
    if (!scripts) return fs.existsSync(path.join(cwd, 'package.json')) ? null : 'There is no package.json in this folder.'
    return name && !name.startsWith('-') && !(name in scripts) && (at === 1 || !['install', 'add', 'exec', 'dlx', 'create'].includes(name)) ? `package.json has no script called "${name}".${or(nearest(name, Object.keys(scripts)))}` : null
  }
  // The name of a missing file in place of a program: `ranyet mark.py`.
  const file = /^(python[\d.]*|py|node|tsx)$/.test(program) && !rest.includes('-m') && !rest.includes('-c') ? rest.find((w) => !w.startsWith('-')) : /\.(py|[cm]?[jt]s|tsx|html?)$/i.test(program) ? words[0] : undefined
  if (!file || fs.existsSync(path.resolve(cwd, file))) return null
  const folder = path.dirname(path.resolve(cwd, file))
  const near = nearest(path.basename(file), list(folder))
  return `There is no file called ${file} here.${or(near && path.join(path.dirname(file), near).replace(/\\/g, '/'))}`
}
