import vm from 'node:vm'
import type { Control } from '../src/types.ts'
import { analyzeJs } from '../src/analyze/js.ts'
import { watchRanges } from '../src/analyze/lookup.ts'
import { judgeRegions, lineState, linkMarks } from '../src/engine/judge.ts'
import { instrument, type Source } from '../src/instrument/instrument.ts'
import { HOST } from '../src/instrument/plant.ts'
import { hashText } from '../src/text.ts'

const LETTER = { ran: 'R', partial: 'P', never: 'N', unsure: 'U', neutral: '.' } as const

/** Plants markers in `built` (or the text itself), runs it here and returns one letter per original line. */
export function verdict(file: string, text: string, built?: Partial<Source> & { code: string }, run: (code: string) => unknown = (code) => vm.runInThisContext(`(function(){${code}\n})()`)): { letters: string; code: string; result: unknown } {
  const analysis = analyzeJs(file, text)!
  const all = text.split('\n').map((_, i) => i + 1)
  const control: Control = {
    epoch: 1, root: '/repo', cwd: '',
    files: { [file]: { hash: hashText(text), ranges: watchRanges(analysis, all), long: analysis.regions.filter((r) => r.end.line > r.start.line).map((r) => r.start.line), twins: [] } },
  }
  let id = 0
  const source: Source = { url: `/repo/${file}`, map: null, ...built, code: built?.code ?? text }
  const result = instrument(source, { control, disk: { read: () => text, same: () => false }, isFresh: () => false, nextId: () => ++id })
  const hits = new Map<number, Set<number>>()
  const key = HOST
  const before = (globalThis as any)[key]
  ;(globalThis as any)[key] = (n: number, size: number) => Object.assign(new Uint8Array(size), { hit: (i: number) => { hits.set(n, (hits.get(n) ?? new Set()).add(i)) } })
  let value: unknown
  try { value = run(result.code ?? source.code) } finally { (globalThis as any)[key] = before }
  const marks = result.scripts.flatMap((s) => s.marks)
  const hit = result.scripts.flatMap((s) => s.marks.map((_, i) => hits.get(s.id)?.has(i) ?? false))
  const { at } = judgeRegions({ analysis, links: linkMarks(analysis, marks), marks, hit })
  return { letters: analysis.lines.map((owners, i) => LETTER[lineState(analysis, owners, i + 1, at)]).join(''), code: result.code ?? '', result: value }
}

/** Compares line by line, so that a failure shows the code. */
export const table = (text: string, letters: string): string[] => text.split('\n').map((l, i) => `${letters[i]} ${l}`)
