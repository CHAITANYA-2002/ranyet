import { execFile, spawn } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { standIn, standInFor } from './standin.ts'

const run = promisify(execFile)

const settings = (cwd: string) => ({ cwd, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...standInFor(cwd) } })

export async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await run('git', ['-c', 'core.quotepath=off', ...args], { ...settings(cwd), maxBuffer: 256 * 1024 * 1024 })
  return stdout
}

/** Null when git itself answers no. A git that could not be started or was stopped is an error, not an answer. */
const attempt = (cwd: string, args: readonly string[], no: readonly number[] = [1, 128]): Promise<string | null> => git(cwd, args).catch((error: { code?: unknown; stderr?: string }) => {
  if (no.includes(error.code as number)) return null
  throw new Error(`git could not read this repository. ${(error.stderr || (error as Error).message).trim()}`)
})

export async function repoRoot(cwd: string): Promise<string> {
  try { return (await git(cwd, ['rev-parse', '--show-toplevel'])).trim() } catch (error) {
    const { code, stderr } = error as { code?: unknown; stderr?: string }
    if (code === 'ENOENT') throw new Error('ranyet needs git, and no git program was found.')
    if (/not a git repository/i.test(stderr ?? '')) {
      if (standIn(cwd)) return path.resolve(cwd)
      throw new Error('This folder is not inside a git repository. Go to the folder of your project, or run "git init" there first.')
    }
    throw new Error(`git could not read this repository. ${(stderr ?? '').trim()}`)
  }
}

/** Pins the starting commit, so committing halfway does not empty the view. Null means a repo with no commits. */
export async function resolveBase(root: string, ref: string | undefined): Promise<string | null> {
  if (!ref) return (await attempt(root, ['rev-parse', '--verify', '-q', 'HEAD'], [1]))?.trim() || null
  const merge = await attempt(root, ['merge-base', ref, 'HEAD'])
  if (merge) return merge.trim()
  const direct = await attempt(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])
  if (!direct) throw new Error(`Git does not know "${ref}". Pass a branch, tag or commit to --base.`)
  return direct.trim()
}

/** Something to compare with when nothing is uncommitted: the main branch, or the commit before the last one. */
export async function suggestBase(root: string): Promise<string | null> {
  const branch = (await attempt(root, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim()
  for (const ref of ['main', 'master', 'develop']) if (ref !== branch && await attempt(root, ['rev-parse', '--verify', '-q', `refs/heads/${ref}`])) return ref
  return await attempt(root, ['rev-parse', '--verify', '-q', 'HEAD~1']) ? 'HEAD~1' : null
}

export const allPaths = async (root: string): Promise<string[]> => (await git(root, ['ls-files', '-z', '--cached'])).split('\0').filter(Boolean)

export interface ChangedPath { readonly path: string; readonly oldPath: string | null; readonly status: 'added' | 'modified' | 'untracked' }

export async function changedPaths(root: string, base: string | null): Promise<ChangedPath[]> {
  const untracked = (await git(root, ['ls-files', '-z', '--others', '--exclude-standard'])).split('\0').filter(Boolean)
    .map((path): ChangedPath => ({ path, oldPath: null, status: 'untracked' }))
  if (!base) {
    const staged = (await git(root, ['ls-files', '-z', '--cached'])).split('\0').filter(Boolean)
    return [...staged.map((path): ChangedPath => ({ path, oldPath: null, status: 'added' })), ...untracked]
  }
  const fields = (await git(root, ['diff', '--name-status', '-z', '-M', '--no-ext-diff', base])).split('\0').filter(Boolean)
  const tracked: ChangedPath[] = []
  for (let i = 0; i < fields.length;) {
    const code = fields[i++]![0]
    if (code === 'R' || code === 'C') {
      const oldPath = fields[i++]!
      tracked.push({ path: fields[i++]!, oldPath, status: 'modified' })
      continue
    }
    const path = fields[i++]!
    if (code === 'A') tracked.push({ path, oldPath: null, status: 'added' })
    else if (code !== 'D') tracked.push({ path, oldPath: path, status: 'modified' })
  }
  return [...tracked, ...untracked]
}

/** Output of one git process that reads its questions from its input. */
function converse(cwd: string, args: readonly string[], input: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { ...settings(cwd), stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    let problem = ''
    child.stdout.on('data', (c: Buffer) => out.push(c))
    child.stderr.on('data', (c: Buffer) => { problem += c })
    child.on('error', reject).on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`git could not read this repository. ${problem.trim()}`))))
    child.stdin.on('error', () => { /* it ended early, "close" tells why */ })
    child.stdin.end(input)
  })
}

/**
 * Texts of these files in a commit, all read by one git process. Empty when a file is not part of it. A text that
 * should be there but cannot be read is an error: taken for an empty one, all lines of the file would look new.
 */
export async function filesAt(root: string, base: string, paths: readonly string[]): Promise<Map<string, string>> {
  const texts = new Map<string, string>()
  // The questions are lines, so the rare name with a line break in it is asked for alone.
  const [plain, odd] = [paths.filter((p) => !p.includes('\n')), paths.filter((p) => p.includes('\n'))]
  for (const path of odd) texts.set(path, await git(root, ['cat-file', 'blob', `${base}:${path}`]))
  const out = !plain.length ? Buffer.alloc(0) : await converse(root, ['cat-file', '--batch', '--buffer'], plain.map((p) => `${base}:${p}\n`).join(''))
  let at = 0
  for (const path of plain) {
    const end = out.indexOf(10, at)
    const size = / blob (\d+)$/.exec(out.toString('utf8', at, Math.max(at, end)))?.[1]
    if (end < 0) throw new Error('git stopped in the middle of an answer.')
    if (size !== undefined) texts.set(path, out.toString('utf8', end + 1, end + 1 + Number(size)))
    at = end + 1 + (size === undefined ? 0 : Number(size) + 1)
  }
  const missing = plain.filter((p) => !texts.has(p))
  if (missing.length) {
    const tree = new Set((await git(root, ['ls-tree', '-r', '-z', base])).split('\0').map((row) => / blob \w+\t(.*)$/s.exec(row)?.[1]))
    const lost = missing.find((p) => tree.has(p))
    if (lost !== undefined) throw new Error(`git could not read the earlier version of ${lost}.`)
  }
  return new Map(paths.map((p) => [p, texts.get(p) ?? '']))
}
