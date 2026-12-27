/** What just happened: lines that lit up with the last thing somebody did, and errors. */
import type { Report } from '../../engine/report.ts'

export interface Spot { readonly file: string; readonly line: number }
export interface News { readonly lit: readonly Spot[]; readonly error: (Spot & { readonly message: string }) | null }

/** Everything within this time belongs to the same click. */
const TOGETHER_MS = 1200
const isLit = (state: string | undefined): boolean => state === 'ran' || state === 'partial'

export function createNews() {
  let states = new Map<string, string | undefined>()
  let errors = new Set<string>()
  let last = 0
  let news: News = { lit: [], error: null }
  return (report: Report, now: number): News => {
    const rows = report.files.flatMap((f) => f.hunks.flatMap((h) => h.rows).filter((r) => r.k === 'add').map((r) => ({ file: f.path, line: r.n!, row: r, key: `${f.path}\n${r.n}\n${r.t}` })))
    const isFirst = !states.size
    // After the lights were cleared, everything that runs is news. Before that, only what was dark.
    const lit = isFirst ? [] : rows.filter(({ row, key }) => (report.epoch > 1 ? row.r !== undefined && states.get(key) !== `r${row.r}` : isLit(row.s) && states.has(key) && !isLit(states.get(key)) && !row.b))
    const thrown = rows.filter(({ row, key }) => row.e && !errors.has(`${key}${row.e}`)).at(-1)
    states = new Map(rows.map(({ row, key }) => [key, report.epoch > 1 && row.r ? `r${row.r}` : row.s]))
    errors = new Set(rows.flatMap(({ row, key }) => (row.e ? [`${key}${row.e}`] : [])))
    if (lit.length) {
      const spots = lit.sort((a, b) => (a.row.r ?? 1) - (b.row.r ?? 1)).map(({ file, line }) => ({ file, line }))
      news = { ...news, lit: now - last < TOGETHER_MS ? [...news.lit, ...spots] : spots }
      last = now
    }
    if (thrown) news = { ...news, error: { file: thrown.file, line: thrown.line, message: thrown.row.e! } }
    else if (news.error && !rows.some(({ row }) => row.e)) news = { ...news, error: null }
    return news
  }
}
