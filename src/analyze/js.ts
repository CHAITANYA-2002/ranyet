import { parse, type ParserPlugin } from '@babel/parser'
import type { Analysis, Pos, Region } from '../types.ts'
import { lineAt, lineStarts, normalizeText } from '../text.ts'
import { innermost } from './lookup.ts'
import { COMPILED_AWAY, isMixed, isPage, scriptBlocks } from './scripts.ts'
import { walk, type Node, type Site, type Step } from './walk.ts'

interface Token { type: string | { label: string }; value?: unknown; loc: Node['loc'] }
export interface Program { readonly sites: Site[]; readonly steps: Step[]; readonly tokens: Token[]; readonly isModule: boolean; /** Offset at which code can be added in front of everything that runs. */ readonly start: number; /** Problems that the parser could work around. */ readonly problems: number }

function pluginsFor(file: string): ParserPlugin[] {
  const base = ['decorators', 'explicitResourceManagement'] as ParserPlugin[]
  if (/\.[cm]?ts$/.test(file)) return ['typescript', ...base]
  if (/\.tsx$/.test(file)) return ['typescript', 'jsx', ...base]
  return ['jsx', ...base]
}

/**
 * JavaScript counts two invisible characters as line ends that git, editors and source maps do not count.
 * In strings and comments, where they are found in practice, a space keeps every position.
 */
const parseCode = (file: string, code: string, tokens: boolean) => parse(code.replace(/[\u2028\u2029]/g, ' '), {
  sourceType: 'unambiguous', tokens, errorRecovery: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true,
  allowSuperOutsideMethod: true, allowUndeclaredExports: true, allowNewTargetOutsideFunction: true, plugins: pluginsFor(file),
} as Parameters<typeof parse>[1])

/** Number of problems that the parser could work around. Throws when the code cannot be parsed at all. */
export const countProblems = (file: string, code: string): number => (parseCode(file, code, false).errors as unknown[] | null)?.length ?? 0

/** Behind a byte order mark and a `#!` line. */
const startOf = (code: string): number => /^\uFEFF?(#![^\n]*(\n|$))?/.exec(code)![0].length

/** Throws when the code cannot be parsed. */
export function readProgram(file: string, code: string, tokens: boolean, withPath = false): Program {
  const ast = parseCode(file, code, tokens)
  const program = ast.program as unknown as Node
  const list = (ast.tokens ?? []) as unknown as Token[]
  const names = new Map<string, number>()
  for (const { value } of list) if (typeof value === 'string') names.set(value, (names.get(value) ?? 0) + 1)
  const directives = program.directives as Node[]
  return {
    // The caller of a function in a plain script can be another script or the page.
    ...walk(program, (name) => program.sourceType === 'module' && names.get(name) === 1, code, withPath), tokens: list, isModule: program.sourceType === 'module',
    problems: (ast.errors as unknown[] | null)?.length ?? 0, start: directives.at(-1)?.end ?? startOf(code),
  }
}

/** Calls that end the program. */
const ENDS = /^(await\s+)?(process\.(exit|abort|reallyExit)|Deno\.exit)\s*\(/
const EXITS = new Set(['ReturnStatement', 'ThrowStatement', 'BreakStatement', 'ContinueStatement'])
const STRUCTURE_WORDS = new Set(['else', 'try', 'catch', 'finally', 'do', 'while', 'case', 'default'])

/** Which executable regions own code on each line. Lines holding only punctuation own nothing. */
function ownersByLine(source: string[], tokens: Token[], regions: readonly Region[]): number[][] {
  const owners = source.map(() => new Set<number>())
  const find = innermost(regions)
  for (const token of tokens) {
    if (typeof token.type === 'string') continue // comments
    const { start, end } = token.loc
    for (let line = start.line; line <= Math.min(end.line, source.length); line++) {
      const row = source[line - 1]!
      const from = line === start.line ? start.column : 0
      const text = row.slice(from, line === end.line ? end.column : undefined)
      if (!/[\w$'"`\u0080-\uffff]/.test(text) || STRUCTURE_WORDS.has(text)) continue
      const region = find({ line, col: line === start.line ? start.column : from + text.search(/\S/) })
      if (region && region.kind !== 'none') owners[line - 1]!.add(region.id)
    }
  }
  // Values such as `[]` or `{}` hold no words, but they are still a side of a condition.
  for (const r of regions) if (r.kind !== 'none' && r.kind !== 'optional') owners[r.start.line - 1]?.add(r.id)
  return owners.map((set) => [...set])
}

/** Returns null when the file cannot be parsed, for example halfway through an edit. */
export function analyzeJs(file: string, text: string): Analysis | null {
  const code = normalizeText(text)
  return isMixed(file) ? analyzeMixed(file, code) : analyzeCode(file, code)
}

function analyzeCode(file: string, code: string): Analysis | null {
  try {
    const { sites, tokens } = readProgram(file, code, true, true)
    const regions = sites.map(({ id, kind, type, start, end, parent, guard, path, soft, hoisted, unused, next, head, from, to }): Region => ({
      id, kind, type, start, end, parent, guard, path, ...(soft && kind !== 'statement' ? { soft } : {}), ...(hoisted ? { hoisted } : {}), ...(unused ? { unused } : {}), ...(next === undefined ? {} : { next }), ...(head === undefined ? {} : { head }), ...(EXITS.has(type) || (type === 'ExpressionStatement' && ENDS.test(code.slice(from, to))) ? { exits: true } : {}),
    }))
    return { regions, lines: ownersByLine(code.split('\n'), tokens, regions) }
  } catch {
    return null
  }
}

/** Each script of a page or component is a program of its own: one that fails does not stop the next one. */
function analyzeMixed(file: string, code: string): Analysis | null {
  const starts = lineStarts(code)
  const at = (offset: number): Pos => { const line = lineAt(starts, offset); return { line, col: offset - starts[line - 1]! } }
  const regions: Region[] = []
  const lines = code.split('\n').map((): number[] => [])
  const parts: (readonly [Pos, Pos])[] = []
  for (const block of scriptBlocks(file, code)) {
    const own = code.slice(block.from, block.to)
    const rows = lineStarts(own)
    const [begin, end] = [at(block.from), at(block.to)]
    let made = analyzeCode(`x.${block.kind}`, own)
    if (!made) {
      // Pages that a server fills in are not JavaScript yet. Their scripts count as one piece that nobody can follow.
      if (!isPage(file)) return null
      made = opaque(own.split('\n'))
    }
    const first = regions.length
    const isGone = made.regions.map(() => false)
    const inFile = (p: Pos): Pos => ({ line: p.line + begin.line - 1, col: p.line === 1 ? p.col + begin.col : p.col })
    for (const r of made.regions) {
      // In a component, also what stands outside of the script can use a function.
      const { unused: _, ...rest } = r
      isGone[r.id] = r.parent === null ? block.isCompiled && COMPILED_AWAY.test(own.slice(rows[r.start.line - 1]! + r.start.col, rows[r.end.line - 1]! + r.end.col)) : isGone[r.parent]!
      regions.push({
        ...rest, id: r.id + first, start: inFile(r.start), end: inFile(r.end), parent: r.parent === null ? null : r.parent + first,
        ...(r.next === undefined ? {} : { next: r.next + first }), ...(r.head === undefined ? {} : { head: r.head + begin.line - 1 }), ...(isGone[r.id] ? { kind: 'none' as const } : {}),
      })
    }
    made.lines.forEach((ids, i) => { for (const id of ids) if (!isGone[id]) lines[i + begin.line - 1]!.push(id + first) })
    parts.push([begin, end])
  }
  return { regions, lines, ...(isPage(file) ? { parts } : {}) }
}

/** One region for a whole script. Without any marker in it, it can never count as seen. */
function opaque(rows: readonly string[]): Analysis {
  const region: Region = { id: 0, kind: 'statement', type: 'Unreadable', start: { line: 1, col: 0 }, end: { line: rows.length, col: rows.at(-1)!.length }, parent: null, guard: '' }
  return { regions: [region], lines: rows.map((row) => (/[\w$]/.test(row) ? [0] : [])) }
}
