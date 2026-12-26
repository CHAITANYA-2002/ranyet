import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** What people without a repository have not told git to leave out. */
const LEFT_OUT = ['node_modules/', 'bower_components/', 'venv/', 'env/', '.*/', '__pycache__/', 'site-packages/', 'dist/', 'build/', 'out/', 'target/', 'coverage/']
const MANY = 3000
const TIME_MS = 10_000

const variables = new Map<string, Record<string, string>>()
/** Variables that point git at the stand-in of a folder, if it has one. They never reach the user's command. */
export const standInFor = (folder: string): Record<string, string> => variables.get(path.resolve(folder)) ?? {}

/** A whole home folder or disk is never a project, and reading it would take minutes. */
const isTooWide = (folder: string): boolean => {
  const home = path.resolve(os.homedir())
  return folder === path.parse(folder).root || home === folder || home.startsWith(folder + path.sep)
}

/**
 * Many beginners have no repository yet. An empty one in the temp folder stands in for it, so every line of
 * their files counts as new. Nothing is written to their folder. Returns false when the folder is no project.
 */
export function standIn(folder: string): boolean {
  const root = path.resolve(folder)
  if (isTooWide(root)) return false
  const place = fs.mkdtempSync(path.join(os.tmpdir(), 'ranyet-git-'))
  // Left behind by a kill, it is swept away by the next run like all folders with such a file.
  fs.writeFileSync(path.join(place, 'owner'), String(process.pid))
  const remove = () => { try { fs.rmSync(place, { recursive: true, force: true, maxRetries: 3 }) } catch { /* swept next time */ } }
  const env = { GIT_DIR: path.join(place, '.git'), GIT_WORK_TREE: root }
  try {
    execFileSync('git', ['init', '-q', place], { windowsHide: true, stdio: 'ignore' })
    fs.mkdirSync(path.join(env.GIT_DIR, 'info'), { recursive: true })
    fs.writeFileSync(path.join(env.GIT_DIR, 'info/exclude'), `${LEFT_OUT.join('\n')}\n`)
    const files = execFileSync('git', ['ls-files', '-z', '--others', '--exclude-standard'], { cwd: root, env: { ...process.env, ...env }, windowsHide: true, timeout: TIME_MS, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
    if (files.toString('utf8').split('\0').length > MANY) { remove(); return false }
  } catch { remove(); return false }
  process.once('exit', remove)
  variables.set(root, env)
  return true
}
