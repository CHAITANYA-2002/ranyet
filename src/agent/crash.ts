/** Node prints the line that ended a program as it ran, with the markers in it. People should see the line that they wrote. */
import inspector from 'node:inspector'
import path from 'node:path'
import { types } from 'node:util'
import vm from 'node:vm'
import { MARKER } from '../instrument/instrument.ts'

const MARKERS = /\/\*\+ran\*\/[^]*?\/\*-ran\*\//g
const FRAME = /^(\s+at .*?\(?)((?:file:\/\/)?[^()]+?):(\d+):(\d+)(\)?)$/

/** A place in planted code, as it was before. `col` counts from 1. */
export function unplanted(row: string, col: number): { readonly text: string; readonly col: number } {
  let by = 0
  for (const m of row.matchAll(MARKERS)) {
    if (m.index >= col - 1) break
    by += Math.min(m[0].length, col - 1 - m.index)
  }
  return { text: row.replace(MARKERS, ''), col: col - by }
}

type CodeOf = (file: string) => string | undefined
/** `place`: what Node writes above the stack. Null: nobody can say it for sure. Undefined: it is not about planted code, so Node can write it. */
interface Clean { readonly stack: string; readonly place?: string | null }

/** The stack with the columns of the user's code and without frames of ranyet. */
export function cleanStack(stack: string, codeOf: CodeOf, { isFromNode = false, isRejection = false } = {}): Clean {
  let place: string | null | undefined
  let isFirst = !isFromNode
  const rows = stack.split('\n').flatMap((row) => {
    const at = FRAME.exec(row)
    if (!at) { if (/^\s+at /.test(row)) isFirst = false; return [row] }
    const [, lead, file, line, col, end] = at as unknown as [string, string, string, string, string, string]
    if (path.dirname(file) === __dirname) return []
    const first = isFirst
    isFirst = false
    const code = codeOf(file)?.split('\n')[Number(line) - 1]
    if (code === undefined) return [row]
    const clean = unplanted(code.replace(/\r$/, ''), Number(col))
    if (first) place = placeOf(file, line, clean, /^ReferenceError/.test(stack), isRejection)
    return [`${lead}${file}:${line}:${clean.col}${end}`]
  })
  return { stack: rows.join('\n'), ...(place === undefined ? {} : { place }) }
}

function placeOf(file: string, line: string, { text, col }: { text: string; col: number }, isName: boolean, isRejection: boolean): string | null {
  // Node points at the `throw`, and the stack at the error behind it. For a promise it only has the stack.
  const before = isRejection ? null : /\bthrow\s+$/.exec(text.slice(0, col - 1))
  const here = text.slice(col - 1)
  // An error that is made here and thrown somewhere else.
  if (!before && !isRejection && /^(new\b|[\w$.]*(Error|Exception)\s*\()/.test(here)) return null
  const from = before ? before.index : col - 1
  const width = isName ? /^[\w$]+/.exec(here)?.[0].length ?? 1 : 1
  return `${file}:${line}\n${text}\n${text.slice(0, from).replace(/[^\t]/g, ' ')}${'^'.repeat(width)}\n`
}

/** Code that another thread planted, as the engine has it. Code with a source map is left to those who made the map. */
export function askEngine(): (file: string) => string | undefined {
  const found = new Map<string, string>()
  const session = new inspector.Session()
  try {
    session.connect()
    session.on('Debugger.scriptParsed', ({ params }) => { if (params.url && !params.sourceMapURL) found.set(params.url, params.scriptId) })
    session.post('Debugger.enable')
  } catch { return () => undefined }
  return (file) => {
    const scriptId = found.get(file)
    let code: string | undefined
    if (scriptId) session.post('Debugger.getScriptSource', { scriptId }, (error, answer) => { code = error || !MARKER.test(answer.scriptSource) ? undefined : answer.scriptSource })
    return code
  }
}

/** Errors that this one names as its reasons are printed as well. */
function cleanReasons(error: Error, codeOf: CodeOf, depth = 0): void {
  const { cause, errors } = error as { cause?: unknown; errors?: unknown }
  for (const reason of [cause, ...(Array.isArray(errors) ? errors : [])]) {
    if (depth > 4 || !types.isNativeError(reason) || typeof reason.stack !== 'string') continue
    reason.stack = cleanStack(reason.stack, codeOf).stack
    cleanReasons(reason, codeOf, depth + 1)
  }
}

/**
 * Only for an error that ends the program now. Node writes the line in front of the stack unless it did so before.
 * A script that throws the error once more sets that sign, and the stack can then be written as it should be.
 */
export function showCleanly(error: Error, codeOf: CodeOf, isRejection: boolean): void {
  const code = (error as { code?: unknown }).code
  const { stack, place } = cleanStack(error.stack!, codeOf, { isFromNode: typeof code === 'string' && code.startsWith('ERR_'), isRejection })
  cleanReasons(error, codeOf)
  if (place !== undefined) {
    const key = '__ranyetError'
    Object.defineProperty(globalThis, key, { value: error, configurable: true, enumerable: false })
    try { new vm.Script(`throw globalThis.${key}`).runInThisContext({ displayErrors: true }) } catch { /* that was the point */ }
    delete (globalThis as Record<string, unknown>)[key]
  }
  error.stack = place ? `${place}\n${stack}` : stack
}
