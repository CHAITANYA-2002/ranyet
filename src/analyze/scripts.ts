/** Finds the JavaScript inside files that hold more than that: Vue and Svelte components and HTML pages. */

export interface Block {
  /** Offsets of the code between the tags. */
  readonly from: number
  readonly to: number
  /** What a file with only this code would be called. */
  readonly kind: 'jsx' | 'ts' | 'tsx'
  /** The `<script setup>` of Vue or a script of Svelte, in which some calls only exist for the compiler. */
  readonly isCompiled: boolean
}

const COMPONENT = /\.(vue|svelte)$/i
const PAGE = /\.html?$/i
/** Files whose scripts are only a part of them. */
export const isMixed = (file: string): boolean => COMPONENT.test(file) || PAGE.test(file)
export const isPage = (file: string): boolean => PAGE.test(file)

const JS_TYPE = /^(|module|babel|jsx|(text|application)\/(javascript|ecmascript|x-javascript|babel|jsx|typescript))$/i

/** Names in the tag of a script with their values. */
function attributes(tag: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const [, name, , a, b, c] of tag.matchAll(/([^\s"'<>/=]+)(\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) if (!found.has(name!.toLowerCase())) found.set(name!.toLowerCase(), a ?? b ?? c ?? '')
  return found
}

/** Comments and elements whose content is text. A `<script>` inside one of them is not a script. */
const PARTS = /<!--[^]*?(?:-->|$)|<(script|style|textarea|title|template)\b((?:"[^"]*"|'[^']*'|[^"'>])*)>|<\/?[a-z](?:"[^"]*"|'[^']*'|[^"'>])*>/gi

/** Scripts written into the file itself, in the order of the file. */
export function scriptBlocks(file: string, text: string): Block[] {
  const blocks: Block[] = []
  const pattern = new RegExp(PARTS)
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    const [tag, name] = [m[0], m[1]?.toLowerCase()]
    // What a template holds never runs by itself. In Svelte it is an ordinary tag.
    if (!name || (name === 'template' && /\.svelte$/i.test(file))) continue
    if (tag.endsWith('/>') && (COMPONENT.test(file) || isInDrawing(text, m.index))) continue
    const from = pattern.lastIndex
    const end = name === 'template' ? endOfTemplate(text, from) : text.slice(from).search(new RegExp(`</${name}(?=[\\s/>])`, 'i'))
    const to = end < 0 ? text.length : name === 'template' ? end : from + end
    pattern.lastIndex = to
    if (name !== 'script') continue
    const given = attributes(m[2] ?? '')
    const lang = given.get('lang') ?? ''
    if (given.has('src') || !JS_TYPE.test(given.get('type')?.trim() ?? '') || !text.slice(from, to).trim()) continue
    blocks.push({ from, to, kind: /^tsx$/i.test(lang) ? 'tsx' : /^(ts|typescript)$/i.test(lang) || /typescript/i.test(given.get('type') ?? '') ? 'ts' : 'jsx', isCompiled: given.has('setup') || /\.svelte$/i.test(file) })
  }
  return blocks
}

/** Inside of an `<svg>` a tag such as `<title/>` ends at once. */
const isInDrawing = (text: string, at: number): boolean => { const before = text.slice(0, at).toLowerCase(); return before.lastIndexOf('<svg') > before.lastIndexOf('</svg') }

export const hasScripts = (file: string, text: string): boolean => scriptBlocks(file, text).length > 0

/** Templates can stand inside each other, so the tags are counted. */
function endOfTemplate(text: string, from: number): number {
  const tags = /<!--[^]*?(?:-->|$)|<template\b(?:"[^"]*"|'[^']*'|[^"'>])*>|<\/template\s*>/gi
  tags.lastIndex = from
  for (let depth = 1, m = tags.exec(text); m; m = tags.exec(text)) {
    if (m[0].startsWith('</')) depth -= 1
    else if (!m[0].startsWith('<!--') && !m[0].endsWith('/>')) depth += 1
    if (!depth) return m.index
  }
  return -1
}

/** Calls that the compilers of Vue and Svelte replace. They never run as they are written. */
export const COMPILED_AWAY = /\b(defineProps|defineEmits|defineExpose|defineOptions|defineSlots|defineModel)\s*[<(]|\$props\s*\(/
