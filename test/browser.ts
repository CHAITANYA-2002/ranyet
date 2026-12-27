/** Opens web projects of tests in a real hidden browser. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findBrowser } from '../src/browser/launch.ts'
import { ask } from '../src/browser/local.ts'
import { Session } from '../src/run/session.ts'
import { makeRepo, type Repo } from './harness.ts'

export const skip = !findBrowser() && 'no browser installed'
export const node = process.execPath
export const VITE = path.resolve('node_modules/vite/bin/vite.js')

/** Chrome can hold its files for a while after it was told to stop. That says nothing about ranyet. */
export const dropProfile = (folder: string): void => { try { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch { /* the system empties its folder for such files */ } }

export interface Web { readonly session: Session; page(code: string): Promise<unknown>; letters(file: string): string; until(what: string, check: () => unknown): Promise<void>; status(file: string): string | undefined }

export async function open(repo: Repo, port: number, command: string[], options: { folder?: string; https?: boolean }, body: (web: Web) => Promise<void>): Promise<void> {
  const url = `${options.https ? 'https' : 'http'}://localhost:${port}/`
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-prof-'))
  const session = await Session.open({ cwd: path.join(repo.root, options.folder ?? ''), command })
  let out = ''
  /** What the page itself says when something does not happen. */
  let look = async (): Promise<unknown> => 'no page yet'
  try {
    void session.start((c) => { out += c }).catch(() => null)
    const until = async (what: string, check: () => unknown, tries = 150) => {
      for (let i = 0; i < tries; i++) { if (await Promise.resolve(check()).catch(() => false)) return; await new Promise((r) => setTimeout(r, 100)) }
      assert.fail(`Timed out: ${what}\n${out}\n${await Promise.race([look().catch(String), new Promise((r) => setTimeout(r, 3000, 'the page does not answer'))])}\n${JSON.stringify(session.report().files.map((f) => [f.path, f.status, f.why, f.counts]))}`)
    }
    await until('server', () => ask(url, { timeout: 5000 }).then(() => true), 600) // the first start of a build tool can take long
    const { cdp, tracker } = await session.openBrowser(url, null, { profile, headless: true })
    const target = await tracker.pageSession(`localhost:${port}`)
    const page = async (expression: string) => (await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, target)).result?.value
    look = () => page("[location.href, document.readyState, document.title, ...performance.getEntriesByType('resource').map((e) => `${e.name} ${Math.round(e.startTime)}-${Math.round(e.responseEnd)}`)].join('\\n')")
    const L = { ran: 'R', partial: 'P', never: 'N', unsure: 'U', neutral: '.' } as const
    const file = (name: string) => session.report().files.find((f) => f.path === name)
    await body({
      session, page, until, status: (name) => file(name)?.status,
      letters: (name) => (file(name)?.hunks ?? []).flatMap((h) => h.rows.filter((r) => r.k === 'add').map((r) => L[r.s ?? 'neutral'])).join(''),
    })
  } finally {
    await session.close()
    dropProfile(profile)
  }
}

export const vite = (port: number) => [node, VITE, '--port', String(port), '--strictPort']
export const html = (src: string, body = '') => `<!doctype html><html><head><link rel="icon" href="data:,"></head><body>${body}<script type="module" src="${src}"></script></body></html>`
export const repoWith = (files: Record<string, string>) => {
  const repo = makeRepo({ 'package.json': '{"type":"module"}' })
  fs.symlinkSync(path.resolve('node_modules'), path.join(repo.root, 'node_modules'), 'junction')
  repo.write(files)
  return repo
}
