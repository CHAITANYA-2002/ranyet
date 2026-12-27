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

export const headOf = async (root: string): Promise<string | null> => (await attempt(root, ['rev-parse', '--verify', '-q', 'HEAD'], [1]))?.trim() || null

/** Pins the starting commit, so committing halfway does not empty the view. Null means a repo with no commits. */
export async function resolveBase(root: string, ref: string | undefined): Promise<string | null> {
  if (!ref) return headOf(root)
  const merge = await attempt(root, ['merge-base', ref, 'HEAD'])
  if (merge) return merge.trim()
  const direct = await attempt(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])
  if (!direct) {
    const isShallow = (await attempt(root, ['rev-parse', '--is-shallow-repository']))?.trim() === 'true'
    const branch = ref.replace(/^origin\//, '')
    throw new Error(`Git does not know "${ref}". ${isShallow ? `This copy holds only the newest commits. Get that branch first: git fetch --depth 1 origin ${branch}:refs/remotes/origin/${branch}` : 'Pass a branch, tag or commit to --base.'}`)
  }
  return direct.trim()
}

/** What a pull request or merge request is compared with, when a server for tests runs this. Null anywhere else. */
export async function baseOfRequest(root: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const branch = env.GITHUB_BASE_REF
  const wanted = env.CI_MERGE_REQUEST_DIFF_BASE_SHA || branch
  if (!wanted) return null
  // GitHub checks out the result of the merge. Its first parent is the branch that the request goes into.
  for (const ref of branch ? [`origin/${branch}`, branch, 'HEAD^1'] : [wanted]) {
    if (ref === 'HEAD^1' && !await attempt(root, ['rev-parse', '--verify', '-q', 'HEAD^2'])) continue
    if (await attempt(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])) return ref
  }
  throw new Error(`This checkout does not hold ${wanted}, so there is nothing to compare with. ${branch ? 'Give the step actions/checkout "fetch-depth: 0".' : 'Set GIT_DEPTH to 0.'}`)
}

/** Nothing is uncommitted and there is only one commit: then everything in it counts. */
export const isOnlyCommit = async (root: string, hasChanges: boolean): Promise<boolean> => !hasChanges && await headOf(root) !== null && await suggestBase(root).catch(() => 'HEAD') === null

/** Something to compare with when nothing is uncommitted: the main branch, or the commit before the last one. */
export async function suggestBase(root: string): Promise<string | null> {
  const branch = (await attempt(root, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim()
  for (const ref of ['main', 'master', 'develop']) if (ref !== branch && await attempt(root, ['rev-parse', '--verify', '-q', `refs/heads/${ref}`])) return ref
  return await attempt(root, ['rev-parse', '--verify', '-q', 'HEAD~1']) ? 'HEAD~1' : null
}

export const allPaths = async (root: string): Promise<string[]> => (await git(root, ['ls-files', '-z', '--cached'])).split('\0').filter(Boolean)

export interface ChangedPath { readonly path: string; readonly oldPath: string | null; readonly status: 'added' | 'modified' | 'untracked' }

export async function changedPaths(root: string, base: string | null): Promise<ChangedPath[]> {
  // Side by side, because starting git takes longer than its work.
  const [others, known] = await Promise.all([
    git(root, ['ls-files', '-z', '--others', '--exclude-standard']), git(root, base ? ['diff', '--name-status', '-z', '-M', '--no-ext-diff', base] : ['ls-files', '-z', '--cached']),
  ])
  const untracked = others.split('\0').filter(Boolean).map((path): ChangedPath => ({ path, oldPath: null, status: 'untracked' }))
  const fields = known.split('\0').filter(Boolean)
  return [...(base ? pathsIn(fields) : fields.map((path): ChangedPath => ({ path, oldPath: null, status: 'added' }))), ...untracked]
}

/** What the next commit would take. */
export async function stagedPaths(root: string, base: string | null): Promise<ChangedPath[]> {
  return pathsIn((await git(root, ['diff', '--cached', '--name-status', '-z', '-M', '--no-ext-diff', ...(base ? [base] : [])])).split('\0').filter(Boolean))
}

/** Reads the answer of `git diff --name-status -z`. */
function pathsIn(fields: readonly string[]): ChangedPath[] {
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
  return tracked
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
    const tree = new Set(base ? (await git(root, ['ls-tree', '-r', '-z', base])).split('\0').map((row) => / blob \w+\t(.*)$/s.exec(row)?.[1]) : await allPaths(root))
    const lost = missing.find((p) => tree.has(p))
    if (lost !== undefined) throw new Error(`git could not read the earlier version of ${lost}.`)
  }
  return new Map(paths.map((p) => [p, texts.get(p) ?? '']))
}
