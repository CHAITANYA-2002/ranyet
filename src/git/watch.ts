import fs from 'node:fs'
import path from 'node:path'
import type { Language } from '../types.ts'
import { hasScripts, isMixed } from '../analyze/scripts.ts'
import { isGenerated, normalizeText } from '../text.ts'
import { allPaths, changedPaths, filesAt, stagedPaths, type ChangedPath } from './repo.ts'

export interface ChangedFile extends ChangedPath {
  readonly text: string; readonly baseText: string; readonly language: Language | null
  /** Other files of the repository with the same name. */
  readonly twins: readonly string[]
  /** What is on the disk, when that is not the text that counts. */
  readonly disk?: string
  /** Why it is not followed, although it holds or may hold code that ranyet can read. */
  readonly skipped?: string
}

/** A listed file with what is known about it before the older texts are read. */
interface Seen { readonly change: ChangedPath; readonly language: Language | null; readonly text: string | null; readonly disk?: string; readonly skipped?: string }

const MAX_BYTES = 1024 * 1024

export function languageOf(file: string): Language | null {
  if (/\.([cm]?[jt]s|[jt]sx)$/.test(file) || isMixed(file)) return 'js'
  return /\.py$/.test(file) ? 'python' : null
}

/** Reads the working tree diff. File contents are cached by size and time, base contents by commit. */
export class DiffReader {
  private readonly base = new Map<string, string>()
  private readonly byName = new Map<string, string[]>()
  private namesKey: string | null = null
  private readonly disk = new Map<string, { stamp: string; text: string }>()
  /** `onlyStaged`: leave out what is not about to be committed. */
  constructor(private readonly root: string, private readonly commit: string | null, private readonly onlyStaged = false) {}

  /** The text, or why there is none. */
  private readDisk(file: string): { readonly text: string } | { readonly skipped: string | null } {
    const full = path.join(this.root, file)
    try {
      const stat = fs.lstatSync(full) // links could lead outside the repository
      if (!stat.isFile()) return { skipped: null }
      if (stat.size > MAX_BYTES) return { skipped: 'It is larger than 1 MB.' }
      const stamp = `${stat.mtimeMs}:${stat.size}`
      const cached = this.disk.get(file)
      if (cached?.stamp === stamp) return cached
      const raw = fs.readFileSync(full, 'utf8')
      if (raw.includes('\0')) return { skipped: 'It is not a text file.' }
      const text = normalizeText(raw)
      this.disk.set(file, { stamp, text })
      return { text }
    } catch {
      return { skipped: null }
    }
  }

  /** Git lists the folder of a submodule as if it was a file. */
  private isFolder(file: string): boolean { try { return fs.lstatSync(path.join(this.root, file)).isDirectory() } catch { return false } }

  /** An error is passed on and not remembered, so the next look at the diff tries again. */
  private async readBases(files: readonly string[]): Promise<void> {
    const missing = [...new Set(files)].filter((f) => !this.base.has(f))
    if (!this.commit || !missing.length) return
    for (const [file, text] of await filesAt(this.root, this.commit, missing)) this.base.set(file, normalizeText(text))
  }

  /** All files of the repository by name, read again when the set of changed files is another one. */
  private async names(changes: readonly ChangedPath[], known: Promise<string[]> | null): Promise<Map<string, string[]>> {
    const key = changes.map((c) => c.path).join('\n')
    if (key !== this.namesKey) {
      this.byName.clear()
      for (const file of [...await (known ?? allPaths(this.root)), ...changes.map((c) => c.path)]) {
        const name = path.posix.basename(file).toLowerCase()
        const list = this.byName.get(name) ?? []
        if (!list.includes(file)) this.byName.set(name, [...list, file])
      }
      this.namesKey = key
    }
    return this.byName
  }

  async read(): Promise<ChangedFile[]> {
    // The first time they are needed for sure, so git can look for them at once.
    const known = this.namesKey === null ? allPaths(this.root) : null
    known?.catch(() => { /* asked for below */ })
    const changes = this.onlyStaged ? await stagedPaths(this.root, this.commit) : await changedPaths(this.root, this.commit)
    const byName = await this.names(changes, known)
    const wanted = changes.filter((c) => languageOf(c.path) && !isGenerated(c.path))
    // What git would commit now can be another text than the one on the disk.
    const index = this.onlyStaged ? await filesAt(this.root, '', wanted.map((c) => c.path)) : null
    // Contents of files that are only listed are never read: they may be private.
    const seen = changes.map((change): Seen | null => {
      const language = languageOf(change.path)
      const nothing = { change, language: null, text: null }
      if (!language) return this.isFolder(change.path) ? { ...nothing, skipped: 'It is a git submodule. Start ranyet inside of it to follow it.' } : nothing
      if (isGenerated(change.path)) return /\.d\.[cm]?ts$/.test(change.path) ? nothing : { ...nothing, skipped: /\.min\./.test(change.path) ? 'It is minified.' : 'It is in a folder for packages or build results.' }
      const disk = this.readDisk(change.path)
      const own = 'text' in disk ? disk.text : null
      if (index) return { change, language, text: normalizeText(index.get(change.path) ?? ''), ...(own === null ? {} : { disk: own }) }
      if (own === null) return 'skipped' in disk && disk.skipped ? { ...nothing, skipped: disk.skipped } : null
      return { change, language, text: own }
    }).filter((s) => s !== null)
      // Pages and components without any script hold nothing that ranyet could follow.
      .map((s): Seen => (s.text !== null && isMixed(s.change.path) && !hasScripts(s.change.path, s.text) ? { change: s.change, language: null, text: null } : s))
    await this.readBases(seen.flatMap(({ change, text }) => (text !== null && change.oldPath ? [change.oldPath] : [])))
    const files = seen.map((s): ChangedFile | null => {
      const { change, language, text } = s
      if (!language || text === null) return { ...change, text: '', baseText: '', language: null, twins: [], ...(s.skipped ? { skipped: s.skipped } : {}) }
      const baseText = change.oldPath ? this.base.get(change.oldPath) ?? '' : ''
      const twins = (byName.get(path.posix.basename(change.path).toLowerCase()) ?? []).filter((f) => f !== change.path)
      return text === baseText ? null : { ...change, text, baseText, language, twins, ...(s.disk === undefined ? {} : { disk: s.disk }) }
    })
    return files.filter((f) => f !== null).sort((a, b) => a.path.localeCompare(b.path))
  }
}
