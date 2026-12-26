import http from 'node:http'
import https from 'node:https'

export const isLocal = (url: string): boolean => /^(localhost|127(\.\d+){3}|\[::1\]|.*\.localhost)$/.test(new URL(url).hostname)

export interface Answer { readonly status: number; readonly type: string; readonly location: string | null; /** Compressed, so the body is not readable. */ readonly encoded: boolean; readonly body: string }

const PEEK_BYTES = 64 * 1024
const PEEK_MS = 5000

/**
 * One request to a server on this computer. Its certificate is not checked, because development ones are home-made.
 * body: read all of it. until: read the start of a web page until this is found, because some pages never end.
 */
export function ask(url: string, options: { readonly timeout: number; readonly body?: boolean; readonly until?: RegExp }): Promise<Answer> {
  return new Promise((resolve, reject) => {
    if (!isLocal(url)) { reject(new Error('Only local servers are asked.')); return }
    const request = (url.startsWith('https:') ? https : http).get(url, { headers: { accept: 'text/html,*/*' }, rejectUnauthorized: false, timeout: options.timeout }, (response) => {
      const answer = { status: response.statusCode ?? 0, type: String(response.headers['content-type'] ?? ''), location: response.headers.location ?? null, encoded: !!response.headers['content-encoding'] }
      const { until } = options
      if (!options.body && (!until || answer.encoded || !/text\/html/.test(answer.type))) { response.destroy(); resolve({ ...answer, body: '' }); return }
      const parts: Buffer[] = []
      const text = () => Buffer.concat(parts).toString('utf8')
      const finish = () => { clearTimeout(timer); resolve({ ...answer, body: text() }) }
      const timer = until && setTimeout(() => { finish(); response.destroy() }, PEEK_MS)
      let size = 0
      response.on('data', (c: Buffer) => {
        parts.push(c)
        size += c.length
        if (until && (size > PEEK_BYTES || until.test(text()))) { finish(); response.destroy() }
      }).on('error', (error) => { clearTimeout(timer); reject(error) }).on('end', finish)
    })
    request.on('timeout', () => request.destroy(new Error('No answer in time.'))).on('error', reject)
  })
}
