/** "Clear the lights" is done when the running programs have heard of it, not before. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Session } from '../src/run/session.ts'
import { makeRepo } from './harness.ts'
import { python } from './cli.ts'

const NODE = `const http = require('http')
function add(n) {
  return n + 1
}
http.createServer((q, r) => { r.end(String(q.url === '/add' ? add(1) : 0)) }).listen(5679)
`
const PYTHON = `from http.server import BaseHTTPRequestHandler, HTTPServer
def add(n):
    return n + 1
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(str(add(1) if self.path == "/add" else 0).encode())
HTTPServer(("127.0.0.1", 5680), H).serve_forever()
`

for (const [name, file, text, command, port] of [['Node', 'a.cjs', NODE, process.execPath, 5679], ['Node, an ES module', 'a.mjs', NODE.replace("const http = require('http')", "import http from 'node:http'").replace('5679', '5681'), process.execPath, 5681], ['Python', 'a.py', PYTHON, python, 5680]] as const) {
  test(`${name}: what runs right after the lights were cleared shows up as new`, { skip: !command && 'no Python' }, async () => {
    const repo = makeRepo()
    repo.write({ [file]: text })
    const session = await Session.open({ cwd: repo.root, command: [command!, file] })
    const ask = (path: string) => fetch(`http://127.0.0.1:${port}${path}`).then((r) => r.text(), () => null)
    try {
      void session.start(() => null).catch(() => null)
      for (let i = 0; i < 300 && (await ask('/')) === null; i++) await new Promise((r) => setTimeout(r, 100))
      for (let round = 0; round < 8; round++) {
        await ask('/add')
        await session.mark()
        assert.equal(await ask('/add'), '2')
        const line = () => { session.collect(); return session.report().files[0]!.hunks.flatMap((h) => h.rows).find((r) => r.n === 3)! }
        for (let i = 0; i < 20 && !line().r; i++) await new Promise((r) => setTimeout(r, 50))
        assert.ok(line().r, `round ${round}: line 3 ran after the lights were cleared, and stayed dark`)
      }
    } finally { await session.close(); repo.dispose() }
  })
}
