import type { Cdp } from './cdp.ts'

const TAG = /<(script|link|base)\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi
const attribute = (text: string, name: string): string => {
  const found = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(text)
  return (found?.[1] ?? found?.[2] ?? found?.[3] ?? '').trim().replace(/&amp;/g, '&')
}

/** Addresses in a page whose exact bytes the browser compares with a hash: `integrity` of tags and of import maps. */
export function guardedUrls(html: string, pageUrl: string): string[] {
  if (!/integrity/i.test(html)) return []
  let base = pageUrl
  const found: string[] = []
  const add = (address: string) => { try { found.push(new URL(address, base).href.replace(/#.*$/, '')) } catch { /* not an address */ } }
  for (const tag of html.matchAll(TAG)) {
    const [all, name, attributes] = [tag[0], tag[1]!.toLowerCase(), tag[2]!]
    if (name === 'base') { try { base = new URL(attribute(attributes, 'href'), base).href } catch { /* keep the old one */ } }
    if (name === 'script' && /^importmap$/i.test(attribute(attributes, 'type'))) {
      const start = tag.index + all.length
      const end = html.toLowerCase().indexOf('</script', start)
      try { Object.keys((JSON.parse(html.slice(start, end < 0 ? undefined : end)) as { integrity?: object }).integrity ?? {}).forEach(add) } catch { /* the browser cannot read it either */ }
    }
    const address = attribute(attributes, name === 'link' ? 'href' : 'src')
    if (name !== 'base' && address && attribute(attributes, 'integrity')) add(address)
  }
  return found
}

interface Page { readonly url: string; readonly parts: Buffer[]; size: number; ready: Promise<unknown>; /** This browser does not hand out its text. */ isMute: boolean }
/** A page of a frame: the session that answers for it and its script context. */
export interface FrameContext { readonly session: string; readonly contextId: number }

const PAGE_LIMIT = 8_000_000
/** The answers come from the thread of the page. While it is too busy for them, it could not run the script either. */
const PATIENCE_MS = 5000
const LOOK = `[document.baseURI, [...document.querySelectorAll('script[integrity],link[integrity],script[type=importmap]')].map((e) => e.outerHTML).join('')]`
const REFUSED = /Failed to find a valid digest in the 'integrity' attribute for resource '([^']+)'/

/**
 * Knows the scripts that a page only accepts byte for byte. The text of the page is read while it arrives,
 * without holding it back, because the browser asks for scripts before their tags are in the document.
 */
export class IntegrityWatch {
  private readonly pages = new Map<string, Page>()
  private readonly requests = new Map<string, Page>()
  private readonly refused = new Set<string>()

  constructor(private readonly cdp: Cdp, private readonly contexts: (frame: string | undefined) => readonly FrameContext[], onRefused: (url: string) => void) {
    cdp.on('Network.responseReceived', (p, session) => { if (p.type === 'Document' && p.frameId && session) this.follow(p.frameId, p.requestId, p.response.url, session) })
    cdp.on('Network.dataReceived', (p, session) => { const page = p.data && this.requests.get(`${session} ${p.requestId}`); if (page) this.keep(page, p.data) })
    for (const end of ['Network.loadingFinished', 'Network.loadingFailed']) cdp.on(end, (p, session) => { this.requests.delete(`${session} ${p.requestId}`) })
    cdp.on('Page.frameDetached', (p) => { if (p.reason !== 'swap') this.pages.delete(p.frameId) })
    // The last net, for tags that were added and removed again by code.
    cdp.on('Log.entryAdded', (p) => {
      const url = REFUSED.exec(p.entry.text)?.[1]
      if (url) { this.refused.add(url); onRefused(url) }
    })
  }

  private keep(page: Page, data: string): void {
    const part = Buffer.from(data, 'base64')
    page.size += part.length
    if (page.size < PAGE_LIMIT) page.parts.push(part)
  }

  private follow(frame: string, requestId: string, url: string, session: string): void {
    const page: Page = { url, parts: [], size: 0, ready: Promise.resolve(), isMute: false }
    this.pages.set(frame, page)
    this.requests.set(`${session} ${requestId}`, page)
    // A page that has already arrived completely cannot be read bit by bit any more, but as a whole.
    const whole = async (): Promise<void> => {
      const { body, base64Encoded } = await this.cdp.send<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', { requestId }, session)
      this.keep(page, base64Encoded ? body : Buffer.from(body).toString('base64'))
    }
    page.ready = this.cdp.send<{ bufferedData: string }>('Network.streamResourceContent', { requestId }, session)
      .then((a) => this.keep(page, a.bufferedData), whole).catch(() => { page.isMute = true /* older browsers: the document itself is asked */ })
  }

  /** Whether planted code would be refused. `frame` is the page that asked, or undefined when that is not known. */
  async covers(url: string, frame: string | undefined): Promise<boolean> {
    if (this.refused.has(url)) return true
    // On a busy computer the news of a script can overtake the news of the page that asked for it, and its text.
    const isLate = (page: Page | undefined): boolean => !page || (!page.size && !page.isMute)
    // Frames without a file of their own never have a text, so a frame that has said something is not waited for that long.
    const isSilent = (): boolean => !this.pages.has(frame!) && !this.contexts(frame).length
    for (let i = 0; frame && isLate(this.pages.get(frame)) && i < (isSilent() ? PATIENCE_MS / 50 : 20); i++) await new Promise((r) => setTimeout(r, 50))
    // The answer of the document comes after everything that the browser said about the page before.
    const tags = await inTime(Promise.all(this.contexts(frame).map(async ({ session, contextId }) => {
      const answer = await this.cdp.send('Runtime.evaluate', { expression: LOOK, contextId, returnByValue: true }, session).catch(() => null)
      const [base, html] = (answer?.result?.value ?? ['', '']) as [string, string]
      return guardedUrls(html, base)
    })))
    await inTime(Promise.all([...this.pages.values()].map((p) => p.ready)))
    return !!tags?.flat().includes(url) || [...this.pages.values()].some((p) => guardedUrls(Buffer.concat(p.parts).toString('utf8'), p.url).includes(url))
  }
}

function inTime<T>(work: Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout
  return Promise.race([work, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), PATIENCE_MS) })]).finally(() => clearTimeout(timer))
}
