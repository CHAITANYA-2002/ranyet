/** Runs the demo app under ranyet in a hidden browser, for screenshots and the clip. */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Session } from '../src/run/session.ts'
import { startPanel } from '../src/server/server.ts'

export interface Tab {
  send(method: string, params?: object): Promise<any>
  eval(code: string): Promise<any>
  shot(file: string): Promise<void>
  size(width: number, height: number, scale?: number): Promise<void>
}

export async function stage() {
  const root = path.join(fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ld-demo-'))), 'corner-bakery')
  fs.cpSync('demo/before', root, { recursive: true })
  const identity = ['-c', 'user.name=demo', '-c', 'user.email=demo@example.com', '-c', 'core.autocrlf=false']
  const git = (...args: string[]) => execFileSync('git', [...identity, ...args], { cwd: root, stdio: 'ignore' })
  git('init', '-q')
  git('add', '-A')
  git('commit', '-qm', 'Checkout')
  fs.cpSync('demo/after', root, { recursive: true })
  fs.symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'), 'junction')

  const session = await Session.open({ cwd: root, command: ['npm', 'run', 'dev'] })
  const panel = await startPanel(session)
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-prof-'))
  let out = ''
  void session.start((c) => { out += c }).catch(() => null)
  const until = async (what: string, check: () => Promise<unknown>) => {
    for (let i = 0; i < 150; i++) {
      if (await check().catch(() => false)) return
      await new Promise((r) => setTimeout(r, 100))
    }
    throw new Error(`Timed out: ${what}\n${out}`)
  }
  await until('app', () => fetch('http://localhost:5320/').then((r) => r.ok))
  await until('api', () => fetch('http://localhost:5321/x').then(() => true))
  const { cdp, tracker } = await session.openBrowser('http://localhost:5320/', panel.url, { profile, headless: true })

  const tab = async (match: string): Promise<Tab> => {
    const sessionId = await tracker.pageSession(match)
    const send = (method: string, params: object = {}) => cdp.send(method, params, sessionId)
    return {
      send,
      eval: async (expression) => {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
        if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400))
        return r.result?.value
      },
      shot: async (file) => { await send('Page.bringToFront'); fs.writeFileSync(file, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64')) },
      size: async (width, height, scale = 1) => { await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false }) },
    }
  }
  const app = await tab(':5320')
  const view = await tab('token=')
  await until('page', () => app.eval('!!document.querySelector(".pay")'))
  await until('live view', () => view.eval('document.querySelectorAll(".building").length > 0'))
  const close = async () => {
    panel.close()
    await session.close()
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
  return { session, app, view, root, close }
}
