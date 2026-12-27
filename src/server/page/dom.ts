export const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
export const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] => {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children)
  return node
}
export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`
/** The shortest names that tell these files apart: `cart/index.js` and `pay/index.js`. */
export function namesOf(paths: readonly string[]): Map<string, string> {
  const ends = (path: string, n: number) => path.split('/').slice(-n).join('/')
  const depth = (path: string): number => { let n = 1; while (n < path.split('/').length && paths.some((p) => p !== path && ends(p, n) === ends(path, n))) n += 1; return n }
  return new Map(paths.map((path) => [path, ends(path, depth(path))]))
}
/** Cuts a long name in the middle, because names of one kind differ at their end. */
export const cut = (name: string, most: number): string => (name.length <= most ? name : `${name.slice(0, Math.ceil(most / 2) - 1)}…${name.slice(-Math.floor(most / 2))}`)

const token = document.documentElement.dataset.token ?? ''
/** The page goes on by itself when ranyet runs again with the same port. */
export const isLasting = document.documentElement.dataset.lasting !== undefined
/** False in a saved report. */
export const live = token !== ''
export const address = (route: string): string => `${route}?token=${token}`
export const post = (route: string, body: object = {}): Promise<Response> =>
  fetch(route, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ranyet-token': token }, body: JSON.stringify(body) })

let timer = 0
export function toast(message: string): void {
  $('toast').textContent = message
  clearTimeout(timer)
  timer = window.setTimeout(() => { $('toast').textContent = '' }, 3500)
}
