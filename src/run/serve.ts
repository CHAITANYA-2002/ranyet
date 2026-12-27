/** A small server for a folder of plain web pages, so that `ranyet index.html` needs nothing else. */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const TYPES: Readonly<Record<string, string>> = {
  html: 'text/html', htm: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json', map: 'application/json', txt: 'text/plain', md: 'text/plain', csv: 'text/csv', xml: 'application/xml',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4', webm: 'video/webm', pdf: 'application/pdf', wasm: 'application/wasm', glb: 'model/gltf-binary',
}
const typeOf = (file: string): string => {
  const type = TYPES[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream'
  return /^text\/|json|xml/.test(type) ? `${type}; charset=utf-8` : type
}
const HOST = '127.0.0.1'
const PORTS = [5500, 5501, 5502, 5503, 5504, 0]

/** Address of a page on this server. */
export const addressOf = (page: string, root: string): string => `/${path.relative(root, page).split(path.sep).map(encodeURIComponent).join('/')}`

/** The file that an address stands for, or null. Hidden files such as `.env` are never given out, and neither is anything outside of the folder. */
export function fileFor(root: string, address: string): string | null {
  let name: string
  try { name = decodeURIComponent(new URL(address, 'http://x').pathname) } catch { return null }
  if (name.includes('\0') || name.split(/[\\/]/).some((part) => part.startsWith('.') || part.includes(':'))) return null
  const full = path.join(root, name)
  for (const file of name.endsWith('/') ? [path.join(full, 'index.html')] : [full, `${full}.html`]) {
    try {
      // The native call also turns short names of Windows such as `ENV~1` into the real ones.
      const [real, top] = [fs.realpathSync.native(file), fs.realpathSync.native(root)]
      const inside = path.relative(top, real)
      if (!inside || path.isAbsolute(inside) || inside.split(path.sep).some((part) => part.startsWith('.'))) continue
      if (fs.statSync(real).isFile()) return real
    } catch { /* not there */ }
  }
  return null
}
const isFolder = (root: string, address: string): boolean => fileFor(root, `${address}/`) !== null

/** Serves a folder with a page in it. Without an `index.html` the front address leads to that page. */
export async function serve(page: string, root = path.dirname(page)): Promise<{ readonly url: string; close(): void }> {
  const front = addressOf(page, root)
  const server = http.createServer((req, res) => {
    const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
    // Other websites could reach this server through a name of their own that points to this computer.
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) { res.writeHead(403, headers).end(); return }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, headers).end(); return }
    const [address, query = ''] = (req.url ?? '/').split(/(?=\?)/)
    const file = fileFor(root, address!)
    const other = file ? null : address === '/' ? front : isFolder(root, address!) ? `${address!.replace(/^\/+/, '/')}/${query}` : null
    if (other) { res.writeHead(302, { ...headers, location: other }).end(); return }
    if (!file) { res.writeHead(404, { ...headers, 'content-type': 'text/plain; charset=utf-8' }).end(`There is no file for ${req.url} in this folder.`); return }
    const { size } = fs.statSync(file)
    // Players of sound and video ask for parts of a file.
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    const [from, to] = range ? [Number(range[1]), Math.min(range[2] ? Number(range[2]) : size - 1, size - 1)] : [0, size - 1]
    if (range && from > to) { res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` }).end(); return }
    res.writeHead(range ? 206 : 200, { ...headers, 'content-type': typeOf(file), 'accept-ranges': 'bytes', 'content-length': Math.max(0, to - from + 1), ...(range ? { 'content-range': `bytes ${from}-${to}/${size}` } : {}) })
    if (req.method === 'HEAD' || !size) { res.end(); return }
    fs.createReadStream(file, { start: from, end: to }).on('error', () => res.destroy()).pipe(res)
  })
  for (const port of PORTS) {
    const isOpen = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false))
      server.listen(port, HOST, () => resolve(true))
    })
    server.removeAllListeners('error')
    if (isOpen) return { url: `http://localhost:${(server.address() as { port: number }).port}${front}`, close: () => { server.close(); server.closeAllConnections() } }
  }
  throw new Error('No free port was found for your page.')
}
