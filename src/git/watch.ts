import fs from 'node:fs'
import path from 'node:path'
import type { Language } from '../types.ts'
import { isGenerated, normalizeText } from '../text.ts'
import { allPaths, changedPaths, filesAt, type ChangedPath } from './repo.ts'

export interface ChangedFile extends ChangedPath { readonly text: string; readonly baseText: string; readonly language: Language | null; /** Other files of the repository with the same name. */ readonly twins: readonly string[] }

const MAX_BYTES = 1024 * 1024

export function languageOf(file: string): Language | null {
  if (isGenerated(file)) return null
  if (/\.([cm]?[jt]s|[jt]sx)$/.test(file)) return 'js'
  return /\.py$/.test(file) ? 'python' : null
}

/** Reads the working tree diff. File contents are cached by size and time, base contents by commit. */
export class DiffReader {
  private readonly base = new Map<string, string>()
  private readonly byName = new Map<string, string[]>()
  private namesKey: string | null = null
  private readonly disk = new Map<string, { stamp: string; text: string }>()
  constructor(private readonly root: string, private readonly commit: string | null) {}

  private readDisk(file: string): string | null {
    const full = path.join(this.root, file)
    try {
      const stat = fs.lstatSync(full) // links could lead outside the repository
      if (!stat.isFile() || stat.size > MAX_BYTES) return null
      const stamp = `${stat.mtimeMs}:${stat.size}`
      const cached = this.disk.get(file)
      if (cached?.stamp === stamp) return cached.text
      const raw = fs.readFileSync(full, 'utf8')
      if (raw.includes('\0')) return null
      const text = normalizeText(raw)
      this.disk.set(file, { stamp, text })
      return text
    } catch {
      return null
    }
  }

  /** An error is passed on and not remembered, so the next look at the diff tries again. */
  private async readBases(files: readonly string[]): Promise<void> {
    const missing = [...new Set(files)].filter((f) => !this.base.has(f))
    if (!this.commit || !missing.length) return
    for (const [file, text] of await filesAt(this.root, this.commit, missing)) this.base.set(file, normalizeText(text))
  }

  /** All files of the repository by name, read again when the set of changed files is another one. */
  private async names(changes: readonly ChangedPath[]): Promise<Map<string, string[]>> {
    const key = changes.map((c) => c.path).join('\n')
    if (key !== this.namesKey) {
      this.byName.clear()
      for (const file of [...await allPaths(this.root), ...changes.map((c) => c.path)]) {
        const name = path.posix.basename(file).toLowerCase()
        const list = this.byName.get(name) ?? []
        if (!list.includes(file)) this.byName.set(name, [...list, file])
      }
      this.namesKey = key
    }
    return this.byName
  }

  async read(): Promise<ChangedFile[]> {
    const changes = await changedPaths(this.root, this.commit)
    const byName = await this.names(changes)
    // Contents of files that are only listed are never read: they may be private.
    const seen = changes.map((change) => ({ change, language: languageOf(change.path), text: languageOf(change.path) && this.readDisk(change.path) }))
    await this.readBases(seen.flatMap(({ change, text }) => (text !== null && change.oldPath ? [change.oldPath] : [])))
    const files = seen.map(({ change, language, text }): ChangedFile | null => {
      if (!language) return { ...change, text: '', baseText: '', language, twins: [] }
      if (text === null) return null
      const baseText = change.oldPath ? this.base.get(change.oldPath) ?? '' : ''
      return text === baseText ? null : { ...change, text, baseText, language, twins: (byName.get(path.posix.basename(change.path).toLowerCase()) ?? []).filter((f) => f !== change.path) }
    })
    return files.filter((f) => f !== null).sort((a, b) => a.path.localeCompare(b.path))
  }
}
