import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function candidates(): string[] {
  if (process.env.RANYET_BROWSER) return [process.env.RANYET_BROWSER]
  if (process.platform === 'win32') {
    const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter((r) => r !== undefined)
    return ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe', 'BraveSoftware/Brave-Browser/Application/brave.exe', 'Chromium/Application/chrome.exe']
      .flatMap((app) => roots.map((r) => path.join(r, app)))
  }
  if (process.platform === 'darwin') {
    return ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium'].flatMap((app) =>
      ['/Applications', path.join(os.homedir(), 'Applications')].map((dir) => `${dir}/${app}.app/Contents/MacOS/${app}`))
  }
  const dirs = (process.env.PATH ?? '').split(path.delimiter)
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser'].flatMap((n) => dirs.map((d) => path.join(d, n)))
}

export const findBrowser = (): string | null => candidates().find((c) => fs.existsSync(c)) ?? null

export interface Launched { readonly endpoint: string; readonly process: ChildProcess }

export interface LaunchOptions { readonly headless?: boolean }

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

/** A browser serves one profile only once, so a running ranyet keeps others away from its folder. */
function reserve(profile: string): (() => void) | null {
  const lock = path.join(profile, 'ranyet.lock')
  fs.mkdirSync(profile, { recursive: true })
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' })
      return () => { try { fs.rmSync(lock, { force: true }) } catch { /* a lock of an ended process does not count */ } }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (isAlive(Number(fs.readFileSync(lock, 'utf8')))) return null
      fs.rmSync(lock, { force: true })
    }
  }
  return null
}

/** Starts the installed browser with its own profile, so the user's normal profile is never touched. */
export async function launchBrowser(executable: string, profile: string, options: LaunchOptions = {}): Promise<Launched> {
  let failures = 0
  for (let i = 1; i < 10 && failures < 2; i++) {
    const folder = i === 1 ? profile : `${profile}-${i}`
    const release = reserve(folder)
    if (!release) continue
    try {
      // A browser that is still closing takes the request and ends, so the same folder gets a second chance.
      const launched = await start(executable, folder, options) ?? (await wait(700), await start(executable, folder, options))
      if (launched) { launched.process.once('exit', release); return launched }
    } catch (error) { release(); throw error }
    release()
    failures += 1
  }
  throw new Error(failures ? 'The browser ended right after its start.' : 'All browser profiles of this repository are in use.')
}

/** Null when the browser ended by itself, for example because another one already uses this profile. */
async function start(executable: string, profile: string, options: LaunchOptions): Promise<Launched | null> {
  const portFile = path.join(profile, 'DevToolsActivePort')
  fs.rmSync(portFile, { force: true })
  const child = spawn(executable, [
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    // Without these, every new profile fetches more than 100 MB of models, extensions and lists that nobody needs here.
    '--disable-features=Translate,OptimizationHints', '--disable-background-networking', '--disable-component-update', '--disable-default-apps', '--disable-sync',
    // The profile is for trying things out. Asking for the keychain or the wallet of the system would only bring up a password window.
    '--password-store=basic', '--use-mock-keychain',
    ...(options.headless ? ['--headless=new'] : []),
    ...(process.platform === 'linux' && process.getuid?.() === 0 ? ['--no-sandbox'] : []),
    'about:blank',
  ], { stdio: 'ignore' })
  let ended = false
  const kill = () => { child.kill() }
  process.once('exit', kill)
  child.once('exit', () => { ended = true; process.off('exit', kill) })
  const failed = new Promise<never>((_, reject) => child.once('error', reject))
  const ready = (async () => {
    // A few more looks after the end: some start scripts leave the real browser behind and end themselves.
    for (let i = 0, after = 0; i < 200 && after < 5; i++) {
      await wait(100)
      if (ended) after += 1
      if (!fs.existsSync(portFile)) continue
      let text = ''
      try { text = fs.readFileSync(portFile, 'utf8') } catch { /* being written right now */ }
      const [port, route] = text.trim().split('\n')
      if (port && route) return `ws://127.0.0.1:${port}${route}`
    }
    if (ended) return null
    child.kill()
    throw new Error('The browser did not start within 20 seconds.')
  })()
  const endpoint = await Promise.race([ready, failed])
  return endpoint ? { endpoint, process: child } : null
}
