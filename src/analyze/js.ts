import { parse, type ParserPlugin } from '@babel/parser'
import type { Analysis, Region } from '../types.ts'
import { normalizeText } from '../text.ts'
import { innermost } from './lookup.ts'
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
export function readProgram(file: string, code: string, tokens: boolean): Program {
  const ast = parseCode(file, code, tokens)
  const program = ast.program as unknown as Node
  const list = (ast.tokens ?? []) as unknown as Token[]
  const names = new Map<string, number>()
  for (const { value } of list) if (typeof value === 'string') names.set(value, (names.get(value) ?? 0) + 1)
  const directives = program.directives as Node[]
  return {
    // The caller of a function in a plain script can be another script or the page.
    ...walk(program, (name) => program.sourceType === 'module' && names.get(name) === 1), tokens: list, isModule: program.sourceType === 'module',
    problems: (ast.errors as unknown[] | null)?.length ?? 0, start: directives.at(-1)?.end ?? startOf(code),
  }
}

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
  try {
    const { sites, tokens } = readProgram(file, code, true)
    const regions = sites.map(({ id, kind, type, start, end, parent, guard, hoisted, unused, next, head }): Region => ({
      id, kind, type, start, end, parent, guard, ...(hoisted ? { hoisted } : {}), ...(unused ? { unused } : {}), ...(next === undefined ? {} : { next }), ...(head === undefined ? {} : { head }), ...(EXITS.has(type) ? { exits: true } : {}),
    }))
    return { regions, lines: ownersByLine(code.split('\n'), tokens, regions) }
  } catch {
    return null
  }
}
