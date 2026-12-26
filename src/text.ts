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

/** Build output and dependencies: never the user's own source, however recently written. */
const GENERATED = /(^|\/)(node_modules|dist|build|out|coverage|vendor|__pycache__|venv|\.[^/]+)\/|\.min\.[cm]?js$|\.d\.[cm]?ts$/
export const isGenerated = (file: string): boolean => GENERATED.test(file)

/** Folders where compilers usually put their results. */
export const isBuildOutput = (file: string): boolean => /(^|\/)(dist|build|out|lib)\/.*\.[cm]?js$/.test(file)

export const toPosix = (p: string): string => p.replace(/\\/g, '/')
