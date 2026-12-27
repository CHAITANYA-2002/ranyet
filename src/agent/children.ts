/** Keeps ranyet's settings in the processes and workers that a program starts, or notes that they are missing. */
import childProcess from 'node:child_process'
import type { AgentNote } from '../types.ts'
import { blindIn, runsJs, runsPython } from '../blind.ts'

export interface Settings { /** The `--require` that loads the agent. */ readonly preload: string; /** Folder of the Python agent. */ readonly python: string; readonly separator: string }
type Env = Record<string, string | undefined>

const keyOf = (env: Env, name: string) => Object.keys(env).find((k) => (process.platform === 'win32' ? k.toUpperCase() : k) === name)

/** Puts ranyet back where the program set a variable of its own, such as a larger heap in NODE_OPTIONS. */
export function keepSettings(env: Env, { preload, python, separator }: Settings): Env {
  const [options, paths] = [keyOf(env, 'NODE_OPTIONS'), keyOf(env, 'PYTHONPATH')]
  return {
    ...env,
    ...(options && !env[options]!.includes(preload) ? { [options]: `${preload} ${env[options]}`.trim() } : {}),
    ...(paths && !env[paths]!.includes(python) ? { [paths]: [python, env[paths]].filter(Boolean).join(separator) } : {}),
  }
}

/** Vitest starts this one to end tests that hang. It loads nothing of the user. */
const HELPER = /node_modules[\\/]vitest[\\/]dist[\\/]workers[\\/]watchdog\.js/

export function followChildren(settings: Settings, note: (n: AgentNote) => void): void {
  const check = (words: readonly unknown[], env: Env): void => {
    const line = words.map(String).join(' ')
    if (HELPER.test(line)) return
    const { js, python } = blindIn(line)
    const why = 'a child process was started with its own environment'
    if (runsJs(line) && (js || !keyOf(env, 'NODE_OPTIONS'))) note({ note: 'blind', language: 'js', why: js ?? why })
    if (runsPython(line) && (python || !keyOf(env, 'PYTHONPATH'))) note({ note: 'blind', language: 'python', why: python ?? why })
  }
  const spawnProto = (childProcess.ChildProcess as unknown as { prototype: { spawn: (o: { file: string; args?: string[]; envPairs?: string[] }) => unknown } }).prototype
  const { spawn } = spawnProto
  spawnProto.spawn = function (options) {
    let mine = options
    try {
      if (options.envPairs) {
        const env = keepSettings(Object.fromEntries(options.envPairs.map((p) => { const at = p.indexOf('=', 1); return [p.slice(0, at), p.slice(at + 1)] })), settings)
        check([options.file, ...(options.args ?? []).slice(1)], env)
        // Node sets some fields of this object itself, so it must stay the same one.
        mine = Object.assign(options, { envPairs: Object.entries(env).map(([k, v]) => `${k}=${v}`) })
      }
    } catch { /* only a hint */ }
    return spawn.call(this, mine)
  }
  for (const key of ['spawnSync', 'execFileSync', 'execSync'] as const) {
    const real = childProcess[key] as (...args: unknown[]) => unknown
    const wrapped = function (this: unknown, ...args: unknown[]) {
      let mine = args
      try {
        const at = args.findIndex((a, i) => i > 0 && a && typeof a === 'object' && !Array.isArray(a))
        const options = args[at] as { env?: Env } | undefined
        if (options?.env) mine = args.map((a, i) => (i === at ? { ...options, env: keepSettings(options.env!, settings) } : a))
        check([args[0], ...(Array.isArray(args[1]) ? args[1] : [])], options?.env ?? process.env)
      } catch { /* only a hint */ }
      return real.apply(this, mine)
    }
    ;(childProcess as unknown as Record<string, unknown>)[key] = Object.defineProperties(wrapped, { name: { value: key }, length: { value: real.length } })
  }
}
