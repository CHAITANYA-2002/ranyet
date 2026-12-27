import { spawnSync } from 'node:child_process'
import path from 'node:path'
import type { Analysis, Language } from '../types.ts'
import { hashText } from '../text.ts'
import { PYTHON_DIR } from '../paths.ts'
import { analyzeJs } from './js.ts'

/** Text for one Python process. Small enough to finish well within its time. */
const GROUP_CHARS = 500_000

function findPython(): string | null {
  const names = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python']
  return names.find((name) => {
    const result = spawnSync(name, ['-c', 'import sys; print(sys.version_info >= (3, 8))'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
    return result.stdout?.trim() === 'True'
  }) ?? null
}

export interface Source { readonly file: string; readonly text: string; readonly language: Language | null }

export interface Analyzer {
  /** Analyses many files together, because a Python process for each of them takes far too long. */
  readonly prepare: (sources: readonly Source[]) => void
  readonly analyze: (file: string, text: string, language: Language) => Analysis | null
  /** Why `analyze` has no answer, when that is not the fault of the text. */
  readonly trouble: (file: string, text: string, language: Language) => string | null
  /** Switches to the interpreter that the command itself uses. True when it is a new one. */
  readonly usePython: (program: string) => boolean
  /** Python files wait until `false` is given. Until then they count as unreadable. */
  readonly hold: (on: boolean) => void
}

/** Analysis is pure, so results are kept per text. */
export function createAnalyzer(likelyPython?: string): Analyzer {
  const cache = new Map<string, Analysis | null>()
  const troubles = new Map<string, string>()
  const keyOf = (file: string, text: string, language: Language) => `${language}:${path.extname(file)}:${hashText(text)}`
  let python: string | null | undefined
  let isHeld = false
  /** Answers by name. Undefined when Python gave none. */
  const askPython = (texts: Readonly<Record<string, string>>): Record<string, Analysis | null> | undefined => {
    const ask = (program: string) => {
      // -I: nothing from the repository or the environment takes part.
      const { stdout } = spawnSync(program, ['-I', path.join(PYTHON_DIR, 'ranyet_regions.py')], {
        input: JSON.stringify(texts), encoding: 'utf8', windowsHide: true, timeout: 20_000, maxBuffer: 256 * 1024 * 1024,
      })
      try { return JSON.parse(stdout) as Record<string, Analysis | null> } catch { return undefined }
    }
    if (python === undefined && likelyPython) {
      const answer = ask(likelyPython)
      if (answer) { python = likelyPython; return answer }
    }
    if (python === undefined) python = findPython()
    return python ? ask(python) : undefined
  }
  return {
    hold: (on) => { isHeld = on },
    prepare: (sources) => {
      if (isHeld) return
      const waiting = new Map(sources.flatMap(({ file, text, language }) => (language === 'python' ? [[keyOf(file, text, language), text] as const] : [])).filter(([key]) => !cache.has(key)))
      const groups: Record<string, string>[] = []
      let size = Infinity
      for (const [key, text] of waiting) {
        if (size + text.length > GROUP_CHARS) { groups.push({}); size = 0 }
        groups.at(-1)![key] = text
        size += text.length
      }
      // Files of a group without an answer are asked for one by one later, so one bad file cannot spoil the others.
      for (const group of groups) for (const [key, made] of Object.entries(askPython(group) ?? {})) cache.set(key, made)
    },
    analyze: (file, text, language) => {
      const key = keyOf(file, text, language)
      const cached = cache.get(key)
      if (cached !== undefined) return cached
      if (isHeld && language === 'python') return null
      const answer = language === 'python' ? askPython({ file: text }) : { file: analyzeJs(file, text) }
      const made = answer?.file ?? null
      cache.set(key, made)
      if (answer) troubles.delete(key)
      else troubles.set(key, python ? 'Python took too long to read it.' : 'Reading it takes Python 3.8 or newer, and none was found.')
      return made
    },
    trouble: (file, text, language) => troubles.get(keyOf(file, text, language)) ?? null,
    usePython: (program) => {
      if (program === python) return false
      python = program
      for (const [key, value] of cache) if (value === null && key.startsWith('python:')) cache.delete(key)
      return true
    },
  }
}
