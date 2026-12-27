/** `ranyet solution.py`: a file in place of a command. */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { DIST } from '../paths.ts'
import { addressOf } from './serve.ts'

/** Word with which ranyet starts itself as a small web server. */
export const SERVE = '--serve-page'

function findPython(): string {
  const names = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']
  return names.find((name) => /^Python 3/.test(spawnSync(name, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 }).stdout ?? '')) ?? names[0]!
}

/** A script that the system can start by itself, such as `./tool.py` with a `#!` line. */
function startsItself(file: string): boolean {
  if (process.platform === 'win32') return false
  try { fs.accessSync(file, fs.constants.X_OK); return fs.readFileSync(file, 'latin1').startsWith('#!') } catch { return false }
}

export interface Direct { readonly command: readonly string[]; /** How to say it without ranyet. */ readonly means: string; /** Address of the page to open, when it is one. */ readonly page?: string }

/** The command for a file, or null when this is an ordinary command already. */
export function directCommand(command: readonly string[], cwd: string, version = process.versions.node): Direct | null {
  const [file, ...rest] = command
  if (!file) return null
  const full = path.resolve(cwd, file)
  const end = path.extname(file).toLowerCase()
  try { if (!fs.statSync(full).isFile()) return null } catch { return null }
  if (/^\.html?$/.test(end)) {
    // Pages in a sub folder often load files from beside it, so the folder of the project is served.
    const inside = path.relative(cwd, full)
    const root = inside.startsWith('..') || path.isAbsolute(inside) ? path.dirname(full) : path.resolve(cwd)
    return { command: [process.execPath, path.join(DIST, 'cli.js'), SERVE, full, root], means: `a small web server for ${file}`, page: addressOf(full, root) }
  }
  if (startsItself(full)) return null
  const run = (program: string, ...options: string[]): Direct => ({ command: [program, ...options, file, ...rest], means: [program, ...options, file, ...rest].join(' ') })
  if (end === '.py') return run(findPython())
  if (/^\.[cm]?js$/.test(end)) return run('node')
  if (!/^\.([cm]?ts|tsx)$/.test(end)) return null
  // Node reads types by itself since 22.18, but not everything that TypeScript has.
  for (let folder = path.dirname(full); ; folder = path.dirname(folder)) {
    if (fs.existsSync(path.join(folder, 'node_modules/tsx/package.json'))) return run('node', '--import', 'tsx')
    if (path.dirname(folder) !== folder) continue
    const [major = 0, minor = 0] = version.split('.').map(Number)
    const since = (a: number, b: number): boolean => major > a || (major === a && minor >= b)
    // It reads no JSX, and before 22.6 no types at all.
    if (end === '.tsx' || !since(22, 6)) return run('npx', 'tsx')
    return run('node', ...(since(23, 6) ? [] : ['--experimental-strip-types']))
  }
}
