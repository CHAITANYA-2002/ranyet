import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Control } from '../types.ts'
import { hashText, normalizeText, similarity, toPosix } from '../text.ts'

/** The two file system calls needed here. Agents pass private copies, because tests like to replace `fs`. */
export interface Disk { read(file: string): string | null; same(a: string, b: string): boolean }

export type Match = { readonly file: string } | { readonly unclear: readonly string[] } | null

const LIBRARY = /(^|\/)node_modules\//
/** Vite runs a copy of the user's own config from here. */
const CONFIG_COPY = /(^|\/)node_modules\/\.vite-temp\/[^/]+$/
export const isLibrary = (name: string): boolean => (LIBRARY.test(toPosix(name)) && !CONFIG_COPY.test(toPosix(name))) || /(^|\/)\.(pnp\.c?js$|yarn\/)/.test(toPosix(name))

/** Vite bundles packages ahead of time into here, and monorepo tools give each app a folder of its own. Linked packages of the repository can be among them. */
export const isBundle = (name: string): boolean => /(^|\/)node_modules\/\.vite\/(?:[^/]+\/)*deps[^/]*\/[^/]+$/.test(toPosix(name))
/** Whether such a bundle can hold one of these files. Vite writes the name of each source above its code. */
export function holdsOwn(name: string, code: string, files: readonly string[]): boolean {
  if (!isBundle(name)) return false
  const own = new Set(files.map((f) => path.posix.basename(f)))
  return [...code.matchAll(/^\/\/(?:#region)? ?(\S.*)$/gm)].some(([, source]) => !LIBRARY.test(toPosix(source!)) && own.has(path.posix.basename(toPosix(source!).trimEnd())))
}

/** Vue, Svelte and Astro files are asked for again for each of their styles and templates. Those hold no script. */
export const isMarkup = (url: string): boolean => /\?(?:\w+&)?(?:[^#]*&)?(?:type=(?:style|template)|html-proxy&inline-css|lang\.(?:css|scss|sass|less|styl(?:us)?|postcss|pcss))\b/.test(url)

function decode(text: string): string {
  try { return decodeURIComponent(text) } catch { return text }
}

/** Turns names such as `webpack://app/./src/a.ts?x`, `http://localhost/src/my%20a.ts` or `file:///c:/a.ts` into paths. */
export function cleanName(name: string): string {
  if (name.startsWith('file://')) { try { return toPosix(fileURLToPath(name.replace(/[?#].*$/, ''))) } catch { /* fall through */ } }
  if (/^https?:\/\//.test(name)) return decode(name.replace(/^https?:\/\/[^/]+/, '').replace(/[?#].*$/, '')).replace(/^\/@fs\//, '/').replace(/^\/([a-z]:\/)/i, '$1')
  if (/^(webpack|webpack-internal|turbopack|rsbuild|rspack):\/\//.test(name)) {
    return toPosix(name.replace(/^webpack(-internal)?:\/\/[^/]*\//, '').replace(/^[a-z]+:\/\/\/?/, ''))
      .replace(/^\((\w|-)+\)\//, '').replace(/^\[project\]\//, '').replace(/[?#].*$/, '').replace(/ \[[^\]]*\]( \([^)]*\))?$/, '')
  }
  return toPosix(name)
}

const isAbsolute = (name: string) => /^([a-z]:)?\//i.test(name)

/** Full name of a source listed in a map, seen from the script that carries the map. */
export function sourceName(given: string, root: string, scriptUrl: string): string {
  // Vite adds words such as `?worker_file` to names.
  const source = given.replace(/\?[\w&=.%-]*$/, '')
  const base = root && !root.endsWith('/') ? `${root}/` : root
  if (/^[a-z][a-z-]+:\/\//i.test(source)) return source
  if (isAbsolute(toPosix(source))) return /^https?:/.test(scriptUrl) && !/^[a-z]:/i.test(source) ? new URL(source, scriptUrl).href : source
  const full = base + source
  if (/^[a-z][a-z-]+:\/\//i.test(full)) return full
  // An absolute `sourceRoot` says where the source is, whatever folder the script is in.
  if (isAbsolute(toPosix(full)) && (!/^https?:/.test(scriptUrl) || /^[a-z]:/i.test(full))) return path.posix.normalize(toPosix(full))
  // Addresses end at the top of the server, but a linked package lies outside of the folder that is served.
  const whole = /^https?:/.test(scriptUrl) && isBundle(cleanName(scriptUrl)) ? path.posix.join(`.${path.posix.dirname(cleanName(scriptUrl))}`, full) : ''
  if (whole.startsWith('../')) return whole
  if (/^(https?|file):\/\//.test(scriptUrl)) { try { return new URL(full.split('/').map((p) => encodeURIComponent(decode(p))).join('/'), scriptUrl).href } catch { return full } }
  return path.posix.join(path.posix.dirname(cleanName(scriptUrl)), toPosix(full))
}

const isUrl = (name: string) => /^(https?|webpack|webpack-internal|turbopack|rsbuild|rspack):\/\//.test(name)
/** Number of folders and names that two paths share at their end. */
function commonEnd(a: string, b: string): number {
  const [x, y] = [a.toLowerCase().split('/').reverse(), b.toLowerCase().split('/').reverse()]
  let n = 0
  while (n < x.length && x[n] === y[n]) n += 1
  return n
}

/**
 * For names that point nowhere: a server that adds a prefix to addresses, a build made in another folder, a
 * moved map. Only the text can prove which file it is. A changed file of that name that cannot be ruled out
 * is unclear, because calling it "never loaded" would be a guess.
 */
export function matchByText(rawName: string, text: string | null, control: Control, disk: Disk): Match {
  if (isLibrary(rawName)) return null
  const name = path.posix.normalize(cleanName(rawName))
  if (!isUrl(rawName) && isAbsolute(name) && disk.read(name) !== null) return null
  const changed = Object.keys(control.files)
  const base = path.posix.basename(name).toLowerCase()
  const near = [...new Set([...changed, ...changed.flatMap((f) => control.files[f]!.twins)])].filter((f) => path.posix.basename(f).toLowerCase() === base)
  const mine = (files: readonly string[]) => files.filter((f) => control.files[f])
  if (!mine(near).length) return null
  if (text === null) return { unclear: mine(near) }
  const scored = near.map((file) => {
    const now = disk.read(path.join(control.root, file))
    return { file, end: commonEnd(name, file), score: now === null ? 0 : hashText(now) === hashText(text) ? 2 : similarity(normalizeText(now), text) }
  }).filter((s) => s.score >= 0.5).sort((a, b) => Math.floor(b.score) - Math.floor(a.score) || b.end - a.end || b.score - a.score)
  const [first, second] = scored
  if (!first) return null
  const isSure = first.score >= 0.8 && (!second || Math.floor(first.score) > Math.floor(second.score) || first.end > second.end)
  if (!isSure) return mine(scored.map((s) => s.file)).length ? { unclear: mine(scored.map((s) => s.file)) } : null
  return control.files[first.file] ? { file: first.file } : null
}

/**
 * Finds the changed file that a name refers to. When a name could mean several files of the repository,
 * its text or the folder of the command must settle it. A wrong match would light up lines that never ran.
 */
export function matchFile(rawName: string, text: string | null, control: Control, disk: Disk): Match {
  if (isLibrary(rawName)) return null
  const name = path.posix.normalize(cleanName(rawName))
  const root = toPosix(control.root).replace(/\/$/, '')
  const fold = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s).normalize('NFC')
  const changed = Object.keys(control.files)
  const onDisk = !isUrl(rawName) && isAbsolute(name)

  if (fold(name).startsWith(`${fold(root)}/`)) {
    const relative = name.normalize('NFC').slice(root.normalize('NFC').length + 1)
    const exact = changed.find((f) => fold(f) === fold(relative))
    if (exact) return { file: exact }
    // Disks that ignore case let `./Foo` load `foo.js`.
    const lower = changed.find((f) => f.normalize('NFC').toLowerCase() === relative.normalize('NFC').toLowerCase())
    return lower && disk.same(path.join(control.root, lower), path.join(control.root, relative)) ? { file: lower } : null
  }
  if (onDisk) return null

  const tail = name.replace(/^(\.{0,2}\/)+/, '')
  if (!tail) return null
  const fits = (f: string) => f === tail || f.endsWith(`/${tail}`) || tail.endsWith(`/${f}`)
  const all = [...new Set([...changed, ...changed.flatMap((f) => control.files[f]!.twins)])].filter(fits)
  if (!all.some((f) => control.files[f])) return null
  const accept = (f: string): Match => (control.files[f] ? { file: f } : null)

  if (all.length === 1) {
    // Bundlers shorten names, so a library's own `src/index.ts` can look like the user's.
    const shortened = !/^https?:/.test(rawName)
    const now = shortened && text !== null ? disk.read(path.join(control.root, all[0]!)) : null
    return now !== null && similarity(normalizeText(now), text!) < 0.5 ? null : accept(all[0]!)
  }
  const equal = text === null ? [] : all.filter((f) => {
    const now = disk.read(path.join(control.root, f))
    return now !== null && hashText(now) === hashText(text)
  })
  if (equal.length === 1) return accept(equal[0]!)
  const near = (equal.length ? equal : all).filter((f) => control.cwd && f.startsWith(`${control.cwd}/`))
  if (near.length === 1) return accept(near[0]!)
  return { unclear: (equal.length ? equal : all).filter((f) => control.files[f]) }
}
