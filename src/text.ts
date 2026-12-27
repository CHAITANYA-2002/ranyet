import { createHash } from 'node:crypto'

/** Editors, git and bundlers disagree on line endings and BOMs, so compare one form. */
export const normalizeText = (text: string): string => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')

export const hashText = (text: string): string => createHash('sha1').update(normalizeText(text)).digest('hex')

export const splitLines = (text: string): string[] => normalizeText(text).split('\n')

/** Share of the smaller text's non-blank lines that also exist in the other one. */
export function similarity(a: string, b: string): number {
  const pick = (t: string) => splitLines(t).map((l) => l.trim()).filter((l) => l.length > 1)
  const [small, large] = [pick(a), pick(b)].sort((x, y) => x.length - y.length) as [string[], string[]]
  if (!small.length) return a.trim() === b.trim() ? 1 : 0
  const pool = new Set(large)
  return small.filter((l) => pool.has(l)).length / small.length
}

export const isJs = (file: string): boolean => /\.([cm]?[jt]s|[jt]sx)$/.test(file)

/**
 * Build output and dependencies: never the user's own source, however recently written. A folder called `build` inside
 * of `src` is somebody's own code, and so are the scripts that projects keep in `.github` and the like.
 * agent/python/ranyet_trace.py has the same rules.
 */
const GENERATED = /(^|\/)(node_modules|__pycache__|venv|site-packages|\.(?!github\/|storybook\/|vitepress\/|vuepress\/|husky\/|config\/)[^/]+)\/|^(?!(.*\/)?src\/)(.*\/)?(dist|build|out|coverage|vendor)\/|\.min\.[cm]?js$|\.d\.[cm]?ts$/
export const isGenerated = (file: string): boolean => GENERATED.test(file)

/** Folders where compilers usually put their results. */
export const isBuildOutput = (file: string): boolean => /(^|\/)(dist|build|out|lib)\/.*\.[cm]?js$/.test(file)

export const toPosix = (p: string): string => p.replace(/\\/g, '/')

/** Offsets at which the lines of a text begin. */
export function lineStarts(code: string): number[] {
  const starts = [0]
  for (let i = code.indexOf('\n'); i >= 0; i = code.indexOf('\n', i + 1)) starts.push(i + 1)
  return starts
}
/** Number of the line, from 1, that an offset is on. */
export function lineAt(starts: readonly number[], offset: number): number {
  let low = 0
  let high = starts.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (starts[middle]! <= offset) low = middle + 1
    else high = middle
  }
  return low
}
