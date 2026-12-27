import { randomInt } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Control } from '../types.ts'
import type { Message } from '../run/channel.ts'
import { allPaths, git } from '../git/repo.ts'
import { inlineMap, instrument, mapAddress, pagesWith, type Result, type Trace } from '../instrument/instrument.ts'
import { parseMap, type RawMap } from '../instrument/mapping.ts'
import { cleanName, holdsOwn, isBundle, isLibrary, isMarkup, matchFile, sourceName, type Disk } from '../instrument/names.ts'
import { HOST } from '../instrument/plant.ts'
import { isMixed, isPage, scriptBlocks } from '../analyze/scripts.ts'
import { hideMarkers } from '../agent/hide.ts'
import { hashText, isBuildOutput, isGenerated, isJs, normalizeText, toPosix } from '../text.ts'
import { ask, isLocal } from './local.ts'
import { IntegrityWatch, type FrameContext } from './integrity.ts'
import { canComeFrom, instrumentPage, isNamed, PAGE_MARKS } from './pages.ts'
import type { Cdp } from './cdp.ts'

export interface TrackerHooks {
  readonly control: () => Control
  /** Re-reads the diff now, because the page may load an edit before the regular check notices it. */
  readonly refresh: () => Promise<void>
  readonly emit: (message: Message) => void
}

const BINDING = '__ranyetSend'
/** Runs in every page and worker before its own code. */
const INSTALL = `(() => { const send = globalThis.${BINDING}; if (!send) return; delete globalThis.${BINDING}
  const all = new Map(), host = (id, size) => { let a = all.get(id); if (!a) { a = new Uint8Array(size); a.hit = (i) => { send(id + ':' + i); a[i] = 1 }; all.set(id, a) } return a }
  host.clear = () => { for (const a of all.values()) a.fill(0) }
  // A page can read its own scripts, for example to save itself. It must see them as they were written.
  let isClean = false
  const clean = () => { isClean = true; for (const [kind, key] of [['Node', 'textContent'], ['HTMLElement', 'innerText'], ['HTMLScriptElement', 'text'], ['HTMLScriptElement', 'textContent'], ['HTMLScriptElement', 'innerText'], ['Element', 'innerHTML'], ['Element', 'outerHTML'], ['CharacterData', 'data'], ['Node', 'nodeValue']]) { const proto = globalThis[kind]?.prototype, own = proto && Object.getOwnPropertyDescriptor(proto, key); if (own?.get) Object.defineProperty(proto, key, { ...own, get() { const text = own.get.call(this); return typeof text === 'string' && text.includes('/*+ran*/') ? text.replace(/\\/\\*\\+ran\\*\\/[^]*?\\/\\*-ran\\*\\//g, '') : text } }) } }
  Object.defineProperty(globalThis, '${HOST}', { value: (id, size) => { if (size === ${PAGE_MARKS} && !isClean) clean(); return host(id, size) }, configurable: true })
  globalThis.${HOST}.clear = host.clear
  ;(${hideMarkers})(Function.prototype, (id, marks) => send(id + '!' + marks)) })()`
const CLEAR = `globalThis.${HOST}?.clear()`

const FRAMES = new Set(['page', 'iframe'])
const FOLLOWED = new Set([...FRAMES, 'worker', 'shared_worker', 'service_worker', 'worklet'])
const FOREIGN = /^(chrome|chrome-extension|chrome-error|devtools|about|data|extensions?):|\/@vite\/|\/@react-refresh|\/@id\/__x00__/
/** These describe the original bytes and would be wrong for the planted code. */
const STALE_HEADERS = /^(content-length|content-encoding|transfer-encoding|etag|last-modified|digest|content-digest)$/i
/** Scripts that build tools and their servers add themselves. They hold no code of the user, so a missing source map says nothing. */
const RUNTIME = /\/@id\/|\/_next\/static\/(development\/|[^/]+\/_\w+Manifest\.js|chunks\/(polyfills|webpack|\[?turbopack))|\/(socket\.io|browser-sync|webpack-dev-server|livereload|workbox)[-./]/
/** Turbopack names every module in development, and gives a map to each file with code of the user in it. */
const isTurbopackGlue = (code: string): boolean => /^\(globalThis\S{0,4}TURBOPACK/.test(code) && /TURBOPACK_CHUNK_LISTS|\] \(ecmascript, async loader\)"/.test(code) && mapAddress(code) === null

const LATER_MS = 1200
const MAX_PAGES = 1000
/** The diff is read once a second, and reading it takes a moment. */
const RECENT_MS = 4000

const WHY = {
  path: 'It ran in a way that ranyet cannot follow.',
  update: 'A hot update brought it into the page in a way that ranyet cannot follow. Reload the page to follow it.',
  old: 'The page ran a copy of it that this run of ranyet did not prepare, for example from the cache of a service worker.',
  late: 'It was saved while the page was loading it. Reload the page to follow it.',
  scope: 'It ran in a part of the page that ranyet cannot look into.',
  data: 'The page downloaded it as data, and may have run it in its own way.',
  integrity: 'The page checks the exact bytes of this script, so ranyet left it as it is.',
  refused: 'The page checks the exact bytes of this script and refused the copy with markers. Reload the page.',
  encoding: 'It is not saved as UTF-8, so ranyet left it as it is.',
  busy: 'It was still on its way into the page when the command ended.',
}
/** `hash`: the version that ran, when that is certain. Otherwise the doubt is about every version. */
interface Found { readonly file: string; readonly hash?: string }
/** A script in which nothing of the diff was found, and the diff at that moment. */
interface LateLook { readonly url: string; readonly map: string | null; readonly code: string; readonly control: Control }

const decode = (body: Buffer): string | null => { try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body) } catch { return null } }
const markersIn = (code: string): number[] => [...new Set([...code.matchAll(/\b__ran(\d+)\b/g)].map((m) => Number(m[1])))]
const textsOf = (map: RawMap, url: string): { name: string; text: string | null }[] => [
  ...(map.sources ?? []).flatMap((s, i) => (s ? [{ name: sourceName(s, map.sourceRoot ?? '', url), text: map.sourcesContent?.[i] ?? null }] : [])),
  ...(map.sections ?? []).flatMap((s) => textsOf(s.map, url)),
]
/** A source map that tells where code comes from. Servers such as Vite give built files one that only names the built file. */
function originMap(url: string, text: string | null): RawMap | null {
  const map = text === null ? null : parseMap(text)
  return map && isBuildOutput(cleanName(url)) && textsOf(map, url).every((s) => cleanName(s.name) === cleanName(url)) ? null : map
}
/** Lines that say something about where code comes from, without what build tools like to change. */
const tellingLines = (text: string): Set<string> => new Set(text.split('\n').map((l) => l.replace(/["'`;,\s]/g, '')).filter((l) => l.length >= 12 && !/^(import|export[{*]|\/\/|\*)/.test(l)))
const share = (part: ReadonlySet<string>, whole: ReadonlySet<string>): number => (part.size ? [...part].filter((l) => whole.has(l)).length / part.size : 0)

const disk: Disk = {
  read: (file) => { try { return fs.readFileSync(file, 'utf8') } catch { return null } },
  same: (a, b) => { try { return fs.statSync(a).ino === fs.statSync(b).ino } catch { return false } },
}

/** Plants markers in the scripts that the launched browser loads. The user's server and files stay as they are. */
export class BrowserTracker {
  private readonly targets = new Map<string, string>()
  /** Per target: settled when everything is set up in it. */
  private readonly ready = new Map<string, Promise<void>>()
  /** Type of each session: page, worker and so on. */
  private readonly types = new Map<string, string>()
  /** Per session: script contexts, with the frame that each is the main world of. */
  private readonly contexts = new Map<string, Map<number, string | undefined>>()
  private readonly traces = new Map<string, Trace>()
  private readonly told = new Set<string>()
  /** Other in every run: a service worker or cache may still hold planted code of an earlier one. */
  private readonly firstId = randomInt(1e6, 1e10)
  private lastId = this.firstId
  /** Which text each marker id speaks for. */
  private readonly owners = new Map<number, Found>()
  /** Versions of files that were seen on disk. */
  private readonly versions = new Set<string>()
  /** Lengths of the code that each address got from `plant`. Code of another length came some other way. */
  private readonly passed = new Map<string, Set<number>>()
  /** Code, or a version of a file, that needed no markers or was already reported as unclear. */
  private readonly settled = new Set<string>()
  /** Addresses of scripts and pages that ranyet holds at this moment, by request. */
  private readonly held = new Map<string, string>()
  /** Requests of pages and workers that are under way, to know what a service worker asks for. */
  private readonly requests = new Map<string, { readonly url: string; readonly isData: boolean }>()
  private readonly integrity: IntegrityWatch
  private hasServiceWorker = false

  constructor(private readonly cdp: Cdp, private readonly hooks: TrackerHooks, private readonly options: { readonly ignoredOrigin: string; readonly trustLocal: boolean }) {
    cdp.on('Target.attachedToTarget', (p) => { this.targets.set(p.targetInfo.targetId, p.sessionId); this.types.set(p.sessionId, p.targetInfo.type); this.ready.set(p.targetInfo.targetId, this.attach(p.sessionId, p.targetInfo)) })
    cdp.on('Target.detachedFromTarget', (p) => { this.contexts.delete(p.sessionId); this.types.delete(p.sessionId) })
    cdp.on('Fetch.requestPaused', (p, s) => void this.onResponse(p, s))
    cdp.on('Runtime.bindingCalled', (p) => this.onHit(p))
    cdp.on('Runtime.executionContextCreated', (p, s) => this.contexts.set(s!, (this.contexts.get(s!) ?? new Map()).set(p.context.id, p.context.auxData?.isDefault ? p.context.auxData.frameId : undefined)))
    cdp.on('Runtime.executionContextDestroyed', (p, s) => this.contexts.get(s!)?.delete(p.executionContextId))
    cdp.on('Runtime.executionContextsCleared', (_p, s) => this.contexts.get(s!)?.clear())
    cdp.on('Runtime.exceptionThrown', (p) => this.onError(p.exceptionDetails))
    cdp.on('Log.entryAdded', (p) => { if (p.entry.source === 'security' && /inline script/i.test(p.entry.text) && p.entry.url) this.onRefused(p.entry.url) })
    cdp.on('Debugger.scriptParsed', (p, s) => void this.onScript(p, s).catch(() => null))
    cdp.on('Network.requestWillBeSent', (p, s) => { if (this.types.get(s!) !== 'service_worker') this.requests.set(`${s} ${p.requestId}`, { url: p.request.url, isData: /^(XHR|Fetch)$/.test(p.type) }) })
    cdp.on('Network.responseReceived', (p, s) => this.onAnswer(p, s))
    cdp.on('Network.loadingFailed', (p, s) => { this.requests.delete(`${s} ${p.requestId}`) })
    this.integrity = new IntegrityWatch(cdp, (frame) => this.pagesOf(frame), (url) => { const refused = this.done.get(url)?.result; if (refused?.code) this.tell(this.scriptsOf(refused), WHY.refused) })
  }

  async start(): Promise<void> {
    await this.interceptAll()
    await this.cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
  }

  private hasPages = false
  /** Pages themselves only pass through here when one of them changed, because a page on hold cannot arrive bit by bit. */
  private async interceptAll(): Promise<void> {
    this.hasPages = this.changedPages().length > 0
    await this.intercept('Script', 'Other', ...(this.hasPages ? ['Document'] : []), ...(this.hasServiceWorker ? ['XHR'] : []))
  }
  /** Call this when the diff is another one. */
  async follow(): Promise<void> {
    const now = Date.now()
    for (const { source, at } of this.changedPages().length ? this.recent : []) if (now - at < RECENT_MS) this.tellPages(source, WHY.late)
    if (this.changedPages().length > 0 !== this.hasPages) await this.interceptAll().catch(() => null)
  }
  private changedPages(): string[] { return Object.keys(this.hooks.control().files).filter(isPage) }

  /** For the whole browser: a new window starts loading before anything can be set up for that window alone. */
  private async intercept(...types: string[]): Promise<void> {
    await this.cdp.send('Fetch.enable', { patterns: types.map((resourceType) => ({ urlPattern: '*', resourceType, requestStage: 'Response' })) })
  }

  private pagesOf(frame: string | undefined): FrameContext[] {
    return [...this.contexts].flatMap(([session, ids]) => [...ids].flatMap(([contextId, own]) => (own && (!frame || own === frame) ? [{ session, contextId }] : [])))
  }

  /** Opens the app and returns the id of its page. */
  async open(url: string, newWindow: boolean): Promise<string> {
    // A window that gets its address at once can be faster than the connection to it. Its page would then arrive unseen,
    // and a home-made certificate would be refused.
    const { targetId } = await this.cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', newWindow })
    for (let i = 0; i < 50 && !this.ready.has(targetId); i++) await new Promise((r) => setTimeout(r, 100))
    await this.ready.get(targetId)
    // The answer comes with the page, and a server can take long for the first one.
    void this.cdp.send('Page.navigate', { url }, this.targets.get(targetId)).catch(() => null)
    return targetId
  }

  /** The tracker's own connection to an open page. */
  async pageSession(urlPart: string): Promise<string> {
    // A new page has no address before its first answer arrives.
    for (let i = 0; i < 50; i++) {
      const { targetInfos } = await this.cdp.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets')
      const page = targetInfos.find((t) => t.type === 'page' && t.url.includes(urlPart))
      const session = page && this.targets.get(page.targetId)
      if (session) return session
      await new Promise((r) => setTimeout(r, 100))
    }
    throw new Error(`No open page matches ${urlPart}`)
  }

  /**
   * The new page is on hold until runIfWaitingForDebugger. Some answers only arrive after that, so
   * everything is sent in order first and awaited together.
   */
  private async attach(session: string, { type, url }: { type: string; url: string }): Promise<void> {
    const send = (method: string, params: object = {}) => this.cdp.send(method, params, session).catch(() => null)
    const setup: Promise<unknown>[] = []
    // A service worker can ask for the scripts of its pages itself. The browser then calls them XHR.
    if (type === 'service_worker' && !FOREIGN.test(url) && !this.hasServiceWorker) {
      this.hasServiceWorker = true
      setup.push(this.interceptAll().catch(() => null))
    }
    if (FOLLOWED.has(type)) {
      if (this.options.trustLocal && type === 'page') setup.push(send('Security.setIgnoreCertificateErrors', { ignore: true }))
      setup.push(send('Runtime.enable'), send('Runtime.addBinding', { name: BINDING }))
      if (FRAMES.has(type)) setup.push(send('Page.enable'), send('Page.addScriptToEvaluateOnNewDocument', { source: INSTALL, runImmediately: true }), send('Log.enable'))
      else setup.push(send('Runtime.evaluate', { expression: INSTALL }))
      setup.push(
        send('Network.enable'), send('Network.setCacheDisabled', { cacheDisabled: true }),
        send('Debugger.enable'), send('Debugger.setSkipAllPauses', { skip: true }),
        send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }),
      )
    }
    setup.push(send('Runtime.runIfWaitingForDebugger'))
    await Promise.all(setup)
  }

  /** Scripts of the browser, of libraries and of ranyet's own page. */
  private isOutside(url: string): boolean { return FOREIGN.test(url) || isMarkup(url) || url.startsWith(this.options.ignoredOrigin) || (isLibrary(cleanName(url)) && !isBundle(cleanName(url))) }

  private async onResponse(p: any, session: string | undefined): Promise<void> {
    const go = () => this.cdp.send('Fetch.continueRequest', { requestId: p.requestId }, session).catch(() => null)
    const { url } = p.request as { url: string }
    try {
      const isDocument = p.resourceType === 'Document'
      if ((p.responseStatusCode !== 200 && !(isDocument && p.responseStatusCode >= 400)) || this.isOutside(url)) { await go(); return }
      const headers = (p.responseHeaders ?? []) as { name: string; value: string }[]
      const header = (name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value
      if (isDocument) {
        const isWanted = /text\/html/i.test(header('content-type') ?? '') && !/^\s*attachment/i.test(header('content-disposition') ?? '') && isLocal(url)
          // A page without a length can arrive bit by bit for ever, and must not wait here. Only a likely one is worth that.
          && (header('content-length') !== undefined || this.changedPages().some((f) => isNamed(url, f)))
        if (isWanted) this.held.set(p.requestId, url)
        const planted = isWanted && this.changedPages().length ? await this.plantPage(url, p, session, headers) : null
        if (planted === null) { await go(); return }
        await this.cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId, responseCode: p.responseStatusCode, ...(p.responseStatusText ? { responsePhrase: p.responseStatusText } : {}), body: Buffer.from(planted).toString('base64'),
          responseHeaders: headers.filter((h) => !STALE_HEADERS.test(h.name) || /^last-modified$/i.test(h.name)),
        }, session)
        return
      }
      if (!/javascript|ecmascript|typescript/i.test(header('content-type') ?? '')) { await go(); return }
      const kind = this.types.get(this.targets.get(p.frameId) ?? '')
      const isWorkers = kind === 'service_worker'
      this.held.set(p.requestId, url)
      // Code that is downloaded as data belongs to the app and stays as it is.
      if (p.resourceType === 'XHR' && !(isWorkers && await this.isAskedAsScript(url))) { await go(); return }
      const { body, base64Encoded } = await this.cdp.send('Fetch.getResponseBody', { requestId: p.requestId }, session)
      const bytes = Buffer.from(body, base64Encoded ? 'base64' : 'utf8')
      const code = decode(bytes)
      if (isBundle(cleanName(url)) && !holdsOwn(cleanName(url), code ?? '', Object.keys(this.hooks.control().files))) { await go(); return }
      const reason = async () => (code === null ? WHY.encoding : await this.integrity.covers(url, kind && !FRAMES.has(kind) ? undefined : p.frameId) ? WHY.integrity : null)
      const planted = await this.plant(url, code ?? bytes.toString('utf8'), header('sourcemap') ?? header('x-sourcemap') ?? null, reason)
      if (planted === null) { await go(); return }
      // The type stays as it was: the bytes around the markers are the same, so the browser must read them the same way.
      await this.cdp.send('Fetch.fulfillRequest', {
        requestId: p.requestId, responseCode: 200, body: Buffer.from(planted).toString('base64'), responseHeaders: headers.filter((h) => !STALE_HEADERS.test(h.name)),
      }, session)
    } catch { await go() } finally { this.held.delete(p.requestId) }
  }

  /** Call this before the last look. A script that is on its way at that moment is not one that was never loaded. */
  async settle(): Promise<void> {
    for (let i = 0; i < 20 && this.held.size; i++) await new Promise((r) => setTimeout(r, 50))
    for (const url of this.held.values()) {
      const files = this.filesIn(url, null, null)
      if (files.length) this.tell(files, WHY.busy)
      else this.hooks.emit({ t: 'note', note: 'blind', language: 'js', why: `${cleanName(url).replace(/^\//, '')} was still on its way into the page when the command ended` })
    }
  }

  /** Pages whose rules refused a script with markers. */
  private readonly exact = new Set<string>()
  /** Scripts of pages that were sent on purpose without markers. */
  private readonly unmarked = new Set<string>()

  /** The page with markers in its own scripts, or null when it must stay as it is. */
  private async plantPage(url: string, p: any, session: string | undefined, headers: readonly { name: string; value: string }[]): Promise<string | null> {
    const { body, base64Encoded } = await this.cdp.send('Fetch.getResponseBody', { requestId: p.requestId }, session)
    const bytes = Buffer.from(body, base64Encoded ? 'base64' : 'utf8')
    const html = decode(bytes)
    await this.hooks.refresh()
    const control = this.hooks.control()
    const before = this.done.get(url)
    if (before && before.code === html && before.control === control && !this.exact.has(url)) return before.planted
    const all = (await (this.tracked ??= allPaths(control.root))).filter(isPage)
    const result = instrumentPage(url, html ?? bytes.toString('utf8'), all.slice(0, MAX_PAGES), all.length <= MAX_PAGES, { control, disk, isFresh: () => false, nextId: () => ++this.lastId })
    const rules = [...headers.filter((h) => /^content-security-policy$/i.test(h.name)).map((h) => h.value), ...(html ?? '').match(/<meta[^>]+content-security-policy[^>]*>/gi) ?? []].join('\n')
    const charset = headers.find((h) => /^content-type$/i.test(h.name))?.value ?? ''
    const why = html === null || /charset=(?!"?utf-?8)/i.test(charset) ? WHY.encoding : /sha(256|384|512)-[\w+/=-]{20}/i.test(rules) || this.exact.has(url) ? WHY.integrity : null
    const planted = why === null ? result.code : null
    this.done.set(url, { code: html ?? '', control, result, planted })
    if (why && result.code !== null) this.tell(this.scriptsOf(result), why)
    else this.record(result)
    for (const u of result.unclear) this.tell([{ file: u.file, ...(u.hash ? { hash: u.hash } : {}) }], u.why)
    // Whatever stayed as it was is known, so its silence later is no surprise.
    for (const block of scriptBlocks('x.html', planted ?? html ?? '')) { const code = (planted ?? html ?? '').slice(block.from, block.to); if (!markersIn(code).length) this.unmarked.add(`${url} ${hashText(code)}`) }
    return planted
  }

  /** The rules of a page can say more than ranyet understood. The browser then refuses its scripts, and the page gets the plain ones from now on. */
  private onRefused(url: string): void {
    const known = this.done.get(url)
    if (!known?.planted || this.exact.has(url)) return
    this.exact.add(url)
    this.tell(this.scriptsOf(known.result), WHY.refused)
  }

  /** What a page wants with an address that its service worker asks for. The news of the page may come a moment later. */
  private async isAskedAsScript(url: string): Promise<boolean> {
    for (let i = 0; ; i++) {
      const asked = [...this.requests.values()].filter((r) => r.url === url)
      if (asked.length || i === 5) return asked.length > 0 && !asked.some((r) => r.isData)
      await new Promise((r) => setTimeout(r, 20))
    }
  }

  private onAnswer({ requestId, type, response }: any, session: string | undefined): void {
    this.requests.delete(`${session} ${requestId}`)
    if (!/^(XHR|Fetch)$/.test(type) || response.status !== 200 || this.types.get(session!) === 'service_worker' || this.isOutside(response.url)) return
    this.tell(this.filesIn(response.url, null, null), WHY.data)
  }

  /** A reload asks for the same scripts again. */
  private readonly done = new Map<string, { code: string; control: Control; result: Result; planted: string | null }>()

  /** `reason` tells why the page must get this script as it is, if there is one. */
  private async plant(url: string, code: string, named: string | null, reason: () => Promise<string | null>): Promise<string | null> {
    const address = named ?? mapAddress(code)
    const map = inlineMap(code) ?? (address ? await this.readMap(new URL(address, url).href, url) : null)
    await this.hooks.refresh()
    const before = this.done.get(url)
    const control = this.hooks.control()
    const isKnown = before?.code === code && before.control === control
    const result = isKnown ? before.result : instrument({ url, code, map }, { control, disk, isFresh: () => false, nextId: () => ++this.lastId })
    const why = result.code === null ? null : await reason()
    const planted = why === null ? result.code : null
    this.passed.set(url, (this.passed.get(url) ?? new Set()).add((planted ?? code).replace(/^\uFEFF/, '').length))
    if (planted === null) this.settled.add(hashText(code))
    if (why) this.tell(this.scriptsOf(result), why)
    if (isKnown && before.planted === planted) return planted
    this.done.set(url, { code, control, result, planted })
    if (this.isStrange(code)) this.tell(this.filesIn(url, originMap(url, map), code), WHY.old)
    if (!why) this.record(result)
    for (const u of result.unclear) this.tell([{ file: u.file, ...(u.hash ? { hash: u.hash } : {}) }], u.why, u.weak ? '' : undefined)
    if (!result.scripts.length && !result.unclear.length) this.lookAgain({ url, map, code, control })
    // Maps can be megabytes long, so they are only read again when their first character or the name of the script is suspicious.
    if (!map || !/^\s*[{)]/.test(map) || (isBuildOutput(cleanName(url)) && !originMap(url, map))) await this.reportUnmapped(url, code, result)
    return planted
  }

  private late: LateLook[] = []
  /** The reading of the diff may have begun just before a file was saved for the first time, and then does not know it yet. */
  private lookAgain(script: LateLook): void {
    if (this.late.push(script) > 1) return
    setTimeout(async () => {
      const scripts = this.late
      this.late = []
      await this.hooks.refresh().catch(() => null)
      const now = this.hooks.control()
      for (const { url, map, code, control } of scripts) if (control !== now) this.tell(this.filesIn(url, originMap(url, map), code).filter((f) => f.hash && f.hash === now.files[f.file]?.hash), WHY.late)
    }, LATER_MS).unref()
  }

  private record(result: Result): void {
    for (const s of result.scripts) {
      const hash = hashText(s.text)
      this.owners.set(s.id, { file: s.file, hash })
      if (!s.marks.length) this.settled.add(`${s.file} ${hash}`)
      this.hooks.emit({ t: 'script', script: `web-${s.id}`, runtime: 'browser', file: s.file, text: s.text, marks: s.marks })
    }
    for (const [name, trace] of result.traces) this.traces.set(name, trace)
  }

  private scriptsOf(result: Result): Found[] { return result.scripts.map((s) => this.found(s.file, s.text)) }

  /** Markers that this run did not hand out. */
  private isStrange(code: string): boolean { return markersIn(code).some((id) => id <= this.firstId || id > this.lastId) }

  /** The hash is only passed on for a text that the file really had, because build tools rewrite what they put into maps. */
  private found(file: string, text: string | null): Found {
    const now = this.hooks.control().files[file]?.hash
    if (now) this.versions.add(`${file} ${now}`)
    const hash = text === null ? null : hashText(text)
    return hash && this.versions.has(`${file} ${hash}`) ? { file, hash } : { file }
  }

  /** Changed files that a script was made from, as far as its name and its source map tell. */
  private filesIn(url: string, map: RawMap | null, code: string | null): Found[] {
    const files = new Map<string, Found>()
    for (const { name, text } of [...(map ? textsOf(map, url) : []), { name: url, text: null }]) {
      const match = name ? matchFile(name, text ?? code, this.hooks.control(), disk) : null
      for (const file of !match ? [] : 'file' in match ? [match.file] : match.unclear) {
        const now = text === null && code !== null ? this.textOf(file) : null
        if (!files.has(file)) files.set(file, this.found(file, text ?? (now && normalizeText(code!).includes(now.text.trim()) ? now.text : null)))
      }
    }
    return [...files.values()]
  }

  private readonly texts = new Map<string, { hash: string; text: string; lines: Set<string> }>()
  private textOf(file: string): { text: string; lines: Set<string> } | null {
    const { files, root } = this.hooks.control()
    const known = this.texts.get(file)
    if (known && known.hash === files[file]?.hash) return known
    const whole = files[file] && (isJs(file) || isMixed(file)) ? disk.read(path.join(root, file)) : null
    if (whole === null) return null
    const text = isMixed(file) ? scriptBlocks(file, whole).map((b) => whole.slice(b.from, b.to)).join('\n') : whole
    const made = { hash: files[file]!.hash, text: normalizeText(text), lines: tellingLines(normalizeText(text)) }
    this.texts.set(file, made)
    return made
  }

  /** Changed files whose text is in this code, for scripts that do not say where they come from. */
  private copiesIn(code: string): Found[] {
    const all = normalizeText(code)
    const lines = tellingLines(all)
    return Object.keys(this.hooks.control().files).flatMap((file) => {
      const own = this.textOf(file)
      if (!own) return []
      if (own.text.trim().length >= 10 && all.includes(own.text.trim())) return [this.found(file, own.text)]
      return share(own.lines, lines) >= 0.2 ? [{ file }] : []
    })
  }

  /** A build without a source map may contain any of the changed files. */
  private async reportUnmapped(url: string, code: string, { scripts, unclear }: Pick<Result, 'scripts' | 'unclear'>): Promise<void> {
    if (!isLocal(url) || RUNTIME.test(url) || /sourceURL=webpack/.test(code) || isTurbopackGlue(code)) return
    const own = new Set([...scripts, ...unclear].map((s) => s.file))
    if (!own.size && await this.isUnchanged(url, code).catch(() => false)) return
    const name = cleanName(url).replace(/^\//, '')
    // A bundle can be a changed file itself. Copies of a file are common too, so it must also name what is in it.
    const inside = this.copiesIn(code).filter(({ file }) => !own.has(file) && (!own.size || code.includes(file) || code.includes(file.split('/').slice(-2).join('/'))))
    this.tell(inside, `It ran as part of ${name}, which has no source map.`)
    if (!own.size) this.hooks.emit({ t: 'note', note: 'blind', language: 'js', why: `${name} ran without a source map` })
  }

  private tracked: Promise<string[]> | null = null
  /** A file of the repository without changes, as it is or wrapped into a module, as servers do with images and styles. */
  private async isUnchanged(url: string, code: string): Promise<boolean> {
    const { root } = this.hooks.control()
    const name = cleanName(url).toLowerCase()
    if (/\/@fs\//.test(url) && !name.startsWith(`${toPosix(root).toLowerCase()}/`)) return true
    const files = await (this.tracked ??= allPaths(root))
    const rows = code.split('\n').map((l) => l.trim()).filter((l) => l.length > 1)
    for (const file of files.filter((f) => path.posix.basename(f).toLowerCase() === path.posix.basename(name)).slice(0, 50)) {
      if (!/\.[cm]?[jt]sx?$/.test(file)) return true
      const text = disk.read(path.join(root, file))
      const old = new Set(text?.split('\n').map((l) => l.trim()))
      if (text === null || rows.filter((l) => old.has(l)).length < rows.length / 2) continue
      // Changes of build output are not listed as such, so git is asked.
      if (!isGenerated(file) || !(await git(root, ['status', '--porcelain', '--', file])).trim()) return true
    }
    return false
  }

  /** Only the app's own local server is asked, never a third party named by a script. */
  private async readMap(address: string, scriptUrl: string): Promise<string | null> {
    if (new URL(address).origin !== new URL(scriptUrl).origin || !isLocal(address)) return null
    return ask(address, { timeout: 15_000, body: true }).then((a) => (a.status === 200 ? a.body : null), () => null)
  }

  private onHit({ name, payload }: { name: string; payload: string }): void {
    const at = /^(\d+)([:!])([\d,]+)$/.exec(payload)
    if (name !== BINDING || !at || !this.owners.has(Number(at[1]))) return
    if (at[2] === '!') this.hooks.emit({ t: 'taken', script: `web-${at[1]}`, marks: at[3]!.split(',').map(Number) })
    else this.hooks.emit({ t: 'hit', script: `web-${at[1]}`, mark: Number(at[3]), epoch: this.hooks.control().epoch })
  }

  private onError(details: any): void {
    const text = String(details.exception?.description ?? details.exception?.value ?? details.text ?? 'Error').split('\n')[0]!.slice(0, 200)
    const frames = [...(details.stackTrace?.callFrames ?? []), { url: details.url, lineNumber: details.lineNumber, columnNumber: details.columnNumber }]
    for (const f of frames) {
      const at = this.traces.get(f.url)?.(f.lineNumber + 1, f.columnNumber)
      if (at) { this.hooks.emit({ t: 'throw', file: at.file, line: at.line, col: 0, message: text, epoch: this.hooks.control().epoch }); return }
    }
  }

  /** `unless`: void when a script with such a name is followed. */
  private tell(files: readonly Found[], why: string, unless?: string): void {
    for (const f of files) {
      const key = `${f.file}\n${f.hash}\n${why}`
      if (!this.told.has(key)) this.hooks.emit({ t: 'unclear', ...f, why, ...(unless === undefined ? {} : { unless }) })
      this.told.add(key)
    }
  }

  /**
   * Looks at every script that the browser read. Code of changed files can arrive by other ways than a request
   * for a script: a hot update over a socket, `eval`, a cache, a service worker. Then nothing was planted.
   */
  private async onScript(p: any, session: string | undefined): Promise<void> {
    const { url, scriptId, length, executionContextId } = p as { url: string; scriptId: string; length?: number; executionContextId: number }
    const address = (p.sourceMapURL ?? '') as string
    const isNamed = !!url && !/^(blob|data):/.test(url)
    if ((isNamed && (this.isOutside(url) || (isBundle(cleanName(url)) && !this.done.has(url)))) || (!isNamed && !address && (length ?? 1000) < (this.changedPages().length ? 12 : 40))) return
    const isPassed = this.passed.get(url)?.has(length ?? -1) === true
    const inline = address.startsWith('data:') ? inlineMap(`//# sourceMappingURL=${address}`) : null
    let map = originMap(url, inline)
    // A script inside a page has the address of the page, which says nothing about the script.
    const isInline = isNamed && (p.startLine > 0 || p.startColumn > 0)
    // One that code made from a fetched part of a page has no place in the page, and no address of its own.
    if ((isInline || (!address && (!isNamed || url === p.embedderName))) && (isInline || this.changedPages().length) && await this.onInline(url, scriptId, executionContextId, session)) return
    const seen = (found: Found[]) => (isInline ? found.filter((f) => !isPage(f.file)) : found)
    let files = seen(this.filesIn(url, map, null))
    // An older copy with markers can be just as long, so planted code is always looked at.
    if (isPassed && !files.length) {
      const known = this.done.get(url)
      if (!known?.planted) return
      files = this.scriptsOf(known.result)
    }
    if (!isPassed && (isNamed || map)) {
      const far = !map && address && isNamed && !address.startsWith('data:') ? await this.readMap(new URL(address, url).href, url).catch(() => null) : null
      if (far) { const raw = originMap(url, far); map = raw && { ...raw, sourcesContent: [] } }
      // The first look may share a reading of the diff that began before the last save.
      for (let i = 0; i < 2 && (!i || !files.some((f) => f.hash || !map)); i++) { await this.hooks.refresh(); files = seen(this.filesIn(url, map, null)) }
    }
    // A script that names its sources is believed.
    if (!files.length && (map || (isNamed && !/^https?:/.test(url)))) return
    const source = await this.cdp.send<{ scriptSource: string }>('Debugger.getScriptSource', { scriptId }, session).then((a) => a.scriptSource, () => null)
    if (source === null) { if (!isPassed) this.tell(files, WHY.path); return }
    const ids = markersIn(source)
    if (this.isStrange(source)) { this.tell(files.length ? files : this.copiesIn(source), WHY.old); return }
    if (ids.length) { await this.checkMarkers(ids, source, executionContextId, session); return }
    if (this.settled.has(hashText(source))) return
    if (!map && files.length) files = seen(this.filesIn(url, null, source))
    const missed = (files.length ? files : this.copiesIn(source)).filter((f) => !this.settled.has(`${f.file} ${f.hash}`))
    this.tell(missed, p.stackTrace && isNamed && map ? WHY.update : WHY.path)
    // Not for code written into the page itself, or made by `eval`.
    if (!files.length && isNamed && p.embedderName === url && !p.startLine && !p.startColumn) await this.reportUnmapped(url, source, { scripts: [], unclear: [] })
  }

  /** Scripts of pages without markers that were seen a moment ago. A page can be saved and shown again before the diff knows about it. */
  private readonly recent: { readonly source: string; readonly at: number }[] = []

  /** A script that is written into a page, or was taken from one. True when it was dealt with here. */
  private async onInline(url: string, scriptId: string, contextId: number, session: string | undefined): Promise<boolean> {
    const source = await this.cdp.send<{ scriptSource: string }>('Debugger.getScriptSource', { scriptId }, session).then((a) => a.scriptSource, () => null)
    if (source === null) return false
    const ids = markersIn(source)
    if (ids.length && !this.isStrange(source)) { await this.checkMarkers(ids, source, contextId, session); return true }
    if (this.unmarked.has(`${url} ${hashText(source)}`)) return true
    if (source.length < 200_000) { this.recent.push({ source, at: Date.now() }); if (this.recent.length > 100) this.recent.shift() }
    // It came another way than the page that ranyet prepared: from a service worker, as a part that was fetched, or a moment too early.
    return this.tellPages(source, WHY.path)
  }
  private tellPages(source: string, why: string): boolean {
    const { files, root } = this.hooks.control()
    const pages = this.changedPages().filter((file) => { const text = disk.read(path.join(root, file)); return text !== null && scriptBlocks(file, text).some((b) => canComeFrom(source, text.slice(b.from, b.to))) })
    this.tell(pages.map((file) => ({ file, hash: files[file]!.hash })), why)
    return pages.length > 0
  }

  /** Markers only speak where the reporter is: not in the text of a function that was sent elsewhere, and not in unknown scopes. */
  private async checkMarkers(ids: readonly number[], source: string, contextId: number, session: string | undefined): Promise<void> {
    const cut = ids.filter((id) => !source.includes(`function __ran${id}(`))
    this.tell(cut.flatMap((id) => this.owners.get(id) ?? []), WHY.path)
    const answer = await this.cdp.send('Runtime.evaluate', { expression: `!!globalThis.${HOST}`, contextId, returnByValue: true }, session).catch(() => null)
    if (answer?.result?.value === false) this.tell(ids.flatMap((id) => this.owners.get(id) ?? []), WHY.scope)
  }

  /** Makes every marker report again. */
  async clear(): Promise<void> {
    await Promise.all([...this.contexts].flatMap(([session, ids]) => [...ids.keys()].map((contextId) => this.cdp.send('Runtime.evaluate', { expression: CLEAR, contextId }, session).catch(() => null))))
  }
}
