/**
 * Loaded into every Node process of the user's command, before their code. It plants markers in changed
 * files as they are compiled and writes down which ones are reached. It must never break, slow down or
 * change unrelated code: every entry point falls back to the untouched code.
 */
import inspector from 'node:inspector'
import Module from 'node:module'
import net from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { types } from 'node:util'
import vm from 'node:vm'
import workers from 'node:worker_threads'
import { inlineMap, MARKER } from '../instrument/instrument.ts'
import { parseMap, sourcesOf } from '../instrument/mapping.ts'
import { cleanName, isLibrary, matchFile, sourceName } from '../instrument/names.ts'
import { hashText, normalizeText } from '../text.ts'
import { followChildren, keepSettings, type Settings } from './children.ts'
import { askEngine, showCleanly } from './crash.ts'
import { hideMarkers } from './hide.ts'
import { createHost } from './host.ts'
import { createPlanter } from './planter.ts'

// Tests replace timers. These copies were taken before that.
const { setInterval: every, setTimeout: later } = globalThis

/** `preload`: the `--require` option that brought this file here. */
export function start(dir: string, preload: string): void {
  const { threadId } = workers
  // Programs that are packed into a snapshot cannot take the inspector with them.
  if (process.execArgv.some((a) => /^--(build-snapshot|snapshot-blob)/.test(a))) return
  // Node's own helper threads run no user code, and hooks inside them would break loaders.
  if ((workers as { isInternalThread?: boolean }).isInternalThread) return
  const name = `node-${process.pid}-${threadId}`
  const planter = createPlanter(dir, name, 0)
  const { write, note, transform } = planter
  const first = planter.readControl()
  if (!first) return
  note({ note: 'hello', language: 'js' })
  // V8 reports positions in the code that ran. Coverage tools read them as positions in the file.
  if (process.env.NODE_V8_COVERAGE || /--experimental-test-coverage/.test([...process.execArgv, process.env.NODE_OPTIONS].join(' '))) planter.pause()
  const { post } = inspector.Session.prototype
  inspector.Session.prototype.post = function (this: inspector.Session, ...args: unknown[]) {
    if (args[0] === 'Profiler.startPreciseCoverage') planter.pause()
    return (post as (...a: unknown[]) => void).apply(this, args)
  } as typeof post

  // ---- markers
  let epoch = first.epoch
  const { install, taken, clear } = createHost(planter, name)
  install(globalThis)
  hideMarkers(Function.prototype, taken)

  // ---- where code enters Node
  const proto = (Module as unknown as { prototype: { _compile: (code: string, file: string, ...rest: unknown[]) => unknown } }).prototype
  const compile = proto._compile
  proto._compile = function _compile(this: unknown, code, file, ...rest) {
    if (typeof code !== 'string') return compile.call(this, code, file, ...rest)
    return compile.call(this, /\[turbopack\]_runtime\.js$/.test(file) ? followUpdates(code) : transform(file, code), file, ...rest)
  }

  /** Turbopack, the default of Next.js, runs hot updates on the server through eval. */
  const followUpdates = (code: string): string => {
    const run = globalThis.eval
    const value = (text: unknown): unknown => {
      const url = typeof text === 'string' && ([...text.matchAll(/\/\/[#@] ?sourceURL=(\S+)/g)].at(-1)?.[1] ?? 'update')
      return run(url ? transform(url, text as string, { keepsValue: true }) : text as string)
    }
    Object.defineProperty(globalThis, '__ranyetEval', { value, configurable: true, enumerable: false })
    return code.replace(/\(0, ?eval\)(?=\()/g, '(0,globalThis.__ranyetEval||eval)')
  }

  interface Loaded { format?: string | null; source?: unknown }
  type Load = (url: string, context: unknown, next: (url: string, context: unknown) => Loaded) => Loaded
  const load: Load = (url, context, next) => {
    const loaded = next(url, context)
    const { source, format } = loaded
    if (source == null || (format && !/^(module|commonjs)(-typescript)?$/.test(format))) return loaded
    const code = typeof source === 'string' ? source : Buffer.from(source as Uint8Array).toString('utf8')
    const planted = transform(url, code)
    return planted === code ? loaded : { ...loaded, source: planted }
  }
  type Register = (name: string | URL, ...rest: unknown[]) => unknown
  const module = Module as unknown as { registerHooks?: (hooks: { load?: Load }) => { deregister(): void }; register?: Register }
  const { register } = module
  // In Node 22 the mere presence of such a hook gives imported CommonJS files a `require` without `cache`.
  const registerHooks = parseInt(process.versions.node, 10) >= 24 ? module.registerHooks : undefined
  const { registerHooks: older } = module
  if (older && !registerHooks) {
    // Beside threaded hooks Node hands such hooks no source for CommonJS files, and then complains about that.
    const next = (real: Parameters<Load>[2]): Parameters<Load>[2] => (url, context) => {
      try { return real(url, context) } catch (error) {
        const source = (error as NodeJS.ErrnoException).code === 'ERR_INVALID_RETURN_PROPERTY_VALUE' && url.startsWith('file:') ? planter.disk.read(cleanName(url)) : null
        if (source === null) throw error
        return { format: (context as Loaded | undefined)?.format ?? 'commonjs', source }
      }
    }
    module.registerHooks = (hooks) => older({ ...hooks, ...(hooks.load ? { load: (url, context, real) => load(url, context, (u, c) => hooks.load!(u, c, next(real))) } : {}) })
  }
  // One hook sees each file before other tools change it, the other sees the final code. Whoever comes first plants.
  let mine = registerHooks ? [registerHooks({ load }), registerHooks({ load })] : []
  let threaded = false
  if (registerHooks) {
    module.registerHooks = function (hooks) {
      const theirs = registerHooks(hooks)
      if (!threaded) { mine.pop()?.deregister(); mine.push(registerHooks({ load })) }
      return theirs
    }
  }
  /** Hooks of the program run in a thread that nobody can look into. Those of tools in node_modules do not matter. */
  const noteHooks = (name: unknown, parent?: unknown): void => {
    const file = String(name)
    const from = String((parent as { parentURL?: unknown } | undefined)?.parentURL ?? parent ?? '')
    if (/^(\.|file:|[\\/]|[a-z]:)/i.test(file) && !isLibrary(cleanName(file)) && !(file.startsWith('.') && isLibrary(cleanName(from)))) note({ note: 'blind', language: 'js', why: 'module hooks of the program run in a thread of their own' })
  }
  for (const [i, option] of process.execArgv.entries()) if (/^--(experimental-)?loader(=|$)/.test(option)) noteHooks(option.split('=')[1] ?? process.execArgv[i + 1])
  if (register) {
    // tsx and others use hooks in a separate thread. Node cannot mix those with the ones above, so join them there.
    const join = () => { try { register(pathToFileURL(path.join(__dirname, 'node-loader.mjs')), { data: { dir, owner: threadId, paused: planter.paused } }) } catch { /* old Node: such code is reported as not followed */ } }
    module.register = function (...args) {
      noteHooks(args[0], args[1])
      if (!threaded) { threaded = true; for (const h of mine) h.deregister(); mine = []; join() }
      const result = register(...args)
      join()
      return result
    }
    // Older Node gets the threaded kind from the start. Package managers are only on the way to the real program.
    const isManager = /[\\/](npm|pnpm|yarn|corepack)[\\/](bin|dist|lib)[\\/]/.test(process.argv[1] ?? '')
    if (!registerHooks && !isManager) { threaded = true; join() }
  }

  /** Vitest adds source maps to the code it runs only when it thinks that someone is debugging. */
  if (/[\\/]vitest[\\/]/.test(process.argv[1] ?? '')) {
    const { url } = inspector
    ;(inspector as { url: () => string | undefined }).url = () => url() ?? ''
    ;(Module as unknown as { syncBuiltinESMExports(): void }).syncBuiltinESMExports()
  }

  const nameOf = (options: unknown): string => (typeof options === 'string' ? options : (options as { filename?: string } | undefined)?.filename) ?? 'evalmachine'
  const planted = new WeakSet<object>()
  const known = new WeakSet<object>()
  /** Another context has functions of its own kind. */
  const enter = (context: object): void => {
    install(context)
    if (known.has(context) || !vm.isContext(context)) return
    known.add(context)
    try { hideMarkers(original.runInContext('Function.prototype', context) as { toString: () => string }, taken) } catch { /* only the look of a text */ }
  }
  const original = { ...vm }
  const patchVm = (): void => {
    const run = (key: 'runInThisContext' | 'runInContext' | 'runInNewContext', at: number) => {
      const real = original[key] as (...args: unknown[]) => unknown
      ;(vm as Record<string, unknown>)[key] = function (this: unknown, ...args: unknown[]) {
        // A sealed context cannot take the reporter. The code then runs as it is, and is noticed below.
        const isSealed = at === 2 && typeof args[1] === 'object' && args[1] !== null && !Object.isExtensible(args[1])
        const code = typeof args[0] === 'string' && !isSealed ? transform(nameOf(args[at]), args[0], { keepsValue: true }) : args[0]
        if (code !== args[0]) {
          if (at === 2) args[1] ??= {}
          if (args[1] && at === 2) enter(args[1] as object)
        }
        return real.call(this, code, ...args.slice(1))
      }
    }
    run('runInThisContext', 1); run('runInContext', 2); run('runInNewContext', 2)
    const { compileFunction, Script } = original
    ;(vm as { compileFunction: unknown }).compileFunction = function (this: unknown, code: string, params?: string[], options?: vm.CompileFunctionOptions) {
      const made = typeof code === 'string' ? transform(nameOf(options), code) : code
      if (made !== code && options?.parsingContext) enter(options.parsingContext)
      return compileFunction.call(this, made, params, options)
    }
    ;(vm as { Script: unknown }).Script = new Proxy(Script, {
      construct(target, args: unknown[], newTarget) {
        const code = typeof args[0] === 'string' ? transform(nameOf(args[1]), args[0], { keepsValue: true }) : args[0]
        const made = Reflect.construct(target, [code, ...args.slice(1)], newTarget) as object
        if (code !== args[0]) planted.add(made)
        return made
      },
    })
    // Jest runs ES modules this way.
    const { SourceTextModule } = original as unknown as { SourceTextModule?: new (...args: unknown[]) => object }
    if (SourceTextModule) {
      (vm as unknown as Record<string, unknown>).SourceTextModule = new Proxy(SourceTextModule, {
        construct(target, args: unknown[], newTarget) {
          const options = args[1] as { identifier?: string; context?: object } | undefined
          const code = typeof args[0] === 'string' && options?.identifier ? transform(options.identifier, args[0]) : args[0]
          if (code !== args[0] && options?.context) enter(options.context)
          return Reflect.construct(target, [code, ...args.slice(1)], newTarget) as object
        },
      })
    }
    const methods = Script.prototype as unknown as Record<string, (this: object, context?: object, ...rest: unknown[]) => unknown>
    for (const key of ['runInContext', 'runInNewContext']) {
      const real = methods[key]!
      methods[key] = function (context, ...rest) {
        if (!planted.has(this)) return real.call(this, context, ...rest)
        const target = context ?? {}
        enter(target)
        return real.call(this, target, ...rest)
      }
    }
    ;(Module as unknown as { syncBuiltinESMExports(): void }).syncBuiltinESMExports()
  }
  patchVm()

  // Vite runs server code through `new AsyncFunction(...)`.
  const asyncProto = Object.getPrototypeOf(async () => {}) as object
  const AsyncFunction = (asyncProto as { constructor: new (...args: string[]) => unknown }).constructor
  const planting = { construct: (target: typeof AsyncFunction, args: string[], newTarget: Function) => {
    const code = args.at(-1)
    if (typeof code !== 'string' || !code.includes('source')) return Reflect.construct(target, args, newTarget) as object
    const url = [...code.matchAll(/\/\/[#@] ?sourceURL=(\S+)/g)].at(-1)?.[1] ?? 'async function'
    return Reflect.construct(target, [...args.slice(0, -1), transform(url, code, { mayShift: true })], newTarget) as object
  } }
  Object.defineProperty(asyncProto, 'constructor', { value: new Proxy(AsyncFunction, planting), configurable: true, enumerable: false, writable: false })

  // ---- things worth telling the CLI
  const { listen } = net.Server.prototype
  net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
    const result = (listen as (...a: unknown[]) => net.Server).apply(this, args)
    const check = (tries: number): void => {
      let address: ReturnType<net.Server['address']> = null
      try { address = this.address() } catch { return }
      if (address && typeof address === 'object') note({ note: 'port', port: address.port })
      else if (tries) later(() => check(tries - 1), 100).unref()
    }
    later(() => check(20), 0).unref()
    return result
  } as typeof listen

  const settings: Settings = { preload, python: path.join(dir, 'python'), separator: path.delimiter }
  followChildren(settings, note)
  // A worker with an environment of its own reads its options from there.
  ;(workers as { Worker: unknown }).Worker = new Proxy(workers.Worker, {
    construct(target, args: unknown[], newTarget) {
      const options = args[1] as { env?: unknown } | undefined
      const own = options?.env && typeof options.env === 'object' ? keepSettings({ NODE_OPTIONS: '', ...options.env as Record<string, string> }, settings) : null
      return Reflect.construct(target, own ? [args[0], { ...options, env: own }, ...args.slice(2)] : args, newTarget) as object
    },
  })
  ;(Module as unknown as { syncBuiltinESMExports(): void }).syncBuiltinESMExports()

  process.on('uncaughtExceptionMonitor', (error: unknown, origin: unknown) => {
    try {
      if (!types.isNativeError(error) || typeof error.stack !== 'string') return
      for (const row of error.stack.split('\n').slice(1)) {
        const at = /\(?((?:file:\/\/)?[^()]+?):(\d+):\d+\)?$/.exec(row.trim().replace(/^at (async )?/, ''))
        const file = at && planter.inRepo(cleanName(at[1]!))
        if (!at || !file || !planter.control()!.files[file]) continue
        write({ t: 'throw', file, line: Number(at[2]), col: 0, message: error.stack.split('\n')[0]!.slice(0, 200), epoch })
        break
      }
      // When the program handles it or looks at it, or another thread gets it, the error must stay as it is.
      if (workers.isMainThread && process.listenerCount('uncaughtExceptionMonitor') === 1 && !process.listenerCount('uncaughtException') && !process.hasUncaughtExceptionCaptureCallback()) {
        const engine = threaded ? askEngine() : () => undefined
        showCleanly(error, (file) => planter.codeOf(file) ?? engine(file), origin === 'unhandledRejection')
      }
    } catch { /* only a bonus */ }
  })

  watchForMissed()
  every(() => {
    const state = planter.readControl()
    planter.flush()
    if (!state || state.epoch === epoch) return
    // "Clear the lights" asks to see what runs from now on.
    epoch = state.epoch
    clear()
    note({ note: 'cleared', epoch, from: name })
  }, 200).unref()

  /** Notices code of changed files that reached the engine by another way than the ones above. It never pauses. */
  function watchForMissed(): void {
    const session = new inspector.Session()
    session.connect()
    session.on('Debugger.scriptParsed', ({ params }) => {
      try {
        const { url, sourceMapURL } = params
        if (!url && planter.control() && !planter.paused[0]) {
          const known = planter.readable().filter(({ text }) => text.length <= params.length!)
          const code = known.length ? sourceOf(params.scriptId) : null
          const own = code === null || MARKER.test(code) ? null : normalizeText(code)
          for (const { file, text } of own ? known : []) if (own!.includes(text)) planter.unclear(file, 'The program read its text and ran it in its own way.')
        }
        if (!url || /^(node|evalmachine|chrome)/.test(url) || isLibrary(cleanName(url)) || !planter.control() || planter.paused[0]) return
        const map = sourceMapURL?.startsWith('data:') ? inlineMap(`//# sourceMappingURL=${sourceMapURL}`) : null
        const raw = map === null ? null : parseMap(map)
        for (const source of raw ? [...sourcesOf(raw).map((s) => sourceName(s.source, s.root, url)), url] : [url]) {
          const match = matchFile(source, null, planter.control()!, planter.disk)
          const files = !match ? [] : 'file' in match ? [match.file] : match.unclear
          if (!files.length) continue
          const code = sourceOf(params.scriptId)
          if (code !== null && (MARKER.test(code) || planter.isPlain(code))) return
          const text = raw ? raw.sourcesContent?.[raw.sources?.findIndex((s) => s !== null && sourceName(s, raw.sourceRoot ?? '', url) === source) ?? -1] : code
          for (const file of files) planter.unclear(file, 'It ran in a way that ranyet cannot follow.', { unless: `node-${process.pid}-`, ...(text ? { hash: hashText(text) } : {}) })
        }
      } catch { /* only a hint */ }
    })
    const send = (method: string, params: object = {}) => session.post(method, params, () => { /* not available: no hints */ })
    /** Answers come at once, because the session belongs to this thread. */
    const sourceOf = (scriptId: string): string | null => {
      let code: string | null = null
      session.post('Debugger.getScriptSource', { scriptId }, (error, answer) => { code = error ? null : answer.scriptSource })
      return code
    }
    send('Debugger.enable', { maxScriptsCacheSize: 0 })
    send('Debugger.setSkipAllPauses', { skip: true })
  }
}
