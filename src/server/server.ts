import { spawn } from 'cross-spawn'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { HOME, writeFile } from '../run/home.ts'
import type { Session } from '../run/session.ts'
import { pageHtml } from './html.ts'

const PUSH_MS = 120
const MAX_BODY = 10_000

/** Opens a changed file at a line. The path always comes from the report, never from the request. */
function openEditor(file: string, line: number): Promise<boolean> {
  // Full paths from PATH only: a shell would also look in the current folder, which is the user's repository.
  const locate = (name: string) => (path.isAbsolute(name) ? [name] : (process.env.PATH ?? '').split(path.delimiter).filter((d) => path.isAbsolute(d))
    .flatMap((d) => (process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : ['']).map((end) => path.join(d, name + end))).filter((f) => fs.existsSync(f)).slice(0, 1))
  // "webstorm --line {line} {file}" names the places itself. Without them it is a command that works like VS Code.
  const [own, ...words] = [...(process.env.RANYET_EDITOR ?? '').matchAll(/"([^"]*)"|\S+/g)].map((m) => m[1] ?? m[0])
  const isTemplate = words.some((w) => w.includes('{file}'))
  const editors = (own ? [isTemplate ? own : process.env.RANYET_EDITOR!] : ['code', 'cursor', 'windsurf', 'codium', 'zed']).flatMap(locate)
  const options = isTemplate ? words.map((w) => w.replaceAll('{file}', file).replaceAll('{line}', String(line))) : null
  const attempt = (name: string) => new Promise<boolean>((resolve) => {
    const child = spawn(name, options ?? (/zed(\.\w+)?$/i.test(name) ? [`${file}:${line}`] : ['-g', `${file}:${line}`]), { windowsHide: true, stdio: 'ignore', cwd: path.dirname(name) })
    child.once('error', () => resolve(false))
    child.once('close', (code) => resolve(code === 0))
  })
  return editors.reduce<Promise<boolean>>(async (done, name) => (await done) || attempt(name), Promise.resolve(false))
}

const readBody = (req: http.IncomingMessage) => new Promise<string>((resolve, reject) => {
  let body = ''
  req.on('data', (c: Buffer) => { body += c; if (body.length > MAX_BODY) { reject(new Error('too large')); req.destroy() } })
  req.on('end', () => resolve(body))
  req.on('error', reject)
})

export interface Panel { readonly url: string; close(): void }

/** A page with a fixed port keeps its address, so that an open tab goes on after a restart. The secret behind it stays on this computer. */
function lastingToken(root: string, port: number, file: string): string {
  let secret = ''
  try { secret = fs.readFileSync(file, 'utf8') } catch { /* not there yet */ }
  if (secret.length < 48) writeFile(file, secret = randomBytes(24).toString('hex'))
  return createHmac('sha256', secret).update(`${root}\n${port}`).digest('hex').slice(0, 48)
}

export async function startPanel(session: Session, port = 0, keyFile = path.join(HOME, 'key')): Promise<Panel> {
  const token = port ? lastingToken(session.root, port, keyFile) : randomBytes(24).toString('hex')
  const valid = (given: string | null | undefined) => !!given && given.length === token.length && timingSafeEqual(Buffer.from(given), Buffer.from(token))
  const clients = new Set<http.ServerResponse>()
  let timer: NodeJS.Timeout | null = null
  let last = ''

  const push = () => {
    timer = null
    if (!clients.size) return
    const report = session.report()
    const key = JSON.stringify({ ...report, time: '' })
    if (key === last) return
    last = key
    for (const c of clients) c.write(`data: ${JSON.stringify(report)}\n\n`)
  }
  const stop = session.onChange(() => { timer ??= setTimeout(push, PUSH_MS) })

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const reply = (status: number, body: string, type = 'text/plain; charset=utf-8', headers: http.OutgoingHttpHeaders = {}) => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', ...headers }).end(body)
    }
    // Other websites can send requests to localhost, so check who is asking as well as the token.
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host ?? '')) return reply(403, 'Forbidden')
    if (!valid(req.method === 'POST' ? String(req.headers['x-ranyet-token'] ?? '') : url.searchParams.get('token'))) return reply(403, 'Open the address that ranyet printed in the terminal.')
    const route = `${req.method} ${url.pathname}`
    if (route === 'GET /') return reply(200, pageHtml({ token, isLasting: port !== 0 }), 'text/html; charset=utf-8')
    if (route === 'GET /report') return reply(200, pageHtml({ report: session.report() }), 'text/html; charset=utf-8', { 'content-disposition': 'attachment; filename="ranyet-report.html"' })
    if (route === 'GET /events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      res.write(`data: ${JSON.stringify(session.report())}\n\n`)
      clients.add(res)
      req.on('close', () => clients.delete(res))
      return
    }
    if (route === 'POST /mark') { await session.mark(); return reply(204, '') }
    if (route === 'POST /forget') { session.forget(); return reply(204, '') }
    if (route === 'POST /rebase') { await session.rebase(); return reply(204, '') }
    if (route === 'POST /open') {
      const { file, line } = JSON.parse(await readBody(req)) as { file?: unknown; line?: unknown }
      const known = session.report().files.find((f) => f.path === file)
      if (!known || !Number.isInteger(line)) return reply(400, 'That file is not part of the diff.')
      return (await openEditor(path.join(session.root, known.path), line as number)) ? reply(204, '') : reply(500, 'No editor found. Set RANYET_EDITOR to a command such as "code" or "webstorm --line {line} {file}".')
    }
    reply(404, 'Not found')
  }

  const server = http.createServer((req, res) => { handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(400).end('Bad request') }) })
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => reject(error.code === 'EADDRINUSE' ? new Error(`Port ${port} is in use, perhaps by another ranyet. Close that one, or choose another --port.`) : error))
    server.listen(port, '127.0.0.1', resolve)
  })
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/?token=${token}`,
    close: () => { stop(); if (timer) clearTimeout(timer); clients.forEach((c) => c.end()); server.close(); server.closeAllConnections() },
  }
}
