/** Where ranyet keeps its own files: reports, results of earlier runs and browser profiles. All of them hold or show source code, so only the user may read them. */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findBrowser } from '../browser/launch.ts'

export const HOME = path.join(os.homedir(), '.ranyet')

/** One name per folder on this computer. */
export const idOf = (root: string): string => `${path.basename(root) || 'disk'}-${createHash('sha1').update(root).digest('hex').slice(0, 8)}`
export const memoryOf = (root: string): string => path.join(HOME, 'memory', `${idOf(root)}.json`)
export const reportOf = (root: string): string => path.join(HOME, 'reports', `${idOf(root)}.html`)

export function writeFile(file: string, text: string): string {
  const full = path.resolve(file)
  fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 })
  fs.writeFileSync(full, text, { mode: 0o600 })
  return full
}
/** For files that others read while they are written again and again. */
export function replaceFile(file: string, text: string): void {
  const full = path.resolve(file)
  const draft = `${full}.${process.pid}.tmp`
  try {
    writeFile(draft, text)
    fs.renameSync(draft, full)
  } catch {
    // Windows: somebody reads the file at this moment, so it cannot be exchanged. Writing into it still works.
    try { fs.writeFileSync(full, text) } catch { /* the next time */ }
    try { fs.rmSync(draft, { force: true }) } catch { /* nothing to tidy up */ }
  }
}

/** Snap browsers may not write to hidden folders. */
export const profileOf = (root: string): string =>
  (process.platform === 'linux' && fs.realpathSync(findBrowser() ?? '/').includes('/snap') ? path.join(os.homedir(), 'snap/chromium/common/ranyet', idOf(root)) : path.join(HOME, 'profiles', idOf(root)))
