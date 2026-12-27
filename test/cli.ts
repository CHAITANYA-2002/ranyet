import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Report } from '../src/engine/report.ts'

export const CLI = path.resolve('dist/cli.js')
export const python = [process.env.RANYET_TEST_PYTHON ?? 'python3', 'python3', 'python'].find((p) => spawnSync(p, ['--version'], { encoding: 'utf8' }).stdout?.startsWith('Python 3'))

/** Second number of the Python version, 11 for 3.11. */
export const pythonMinor = python ? Number(/\.(\d+)/.exec(spawnSync(python, ['--version'], { encoding: 'utf8' }).stdout)?.[1]) : 0

/** Reports go to a home folder of their own, so tests never touch the user's. */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-home-'))
process.on('exit', () => { try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* Windows: a program that just ended can still hold it */ } })
/** Settings of the test run itself would change what the programs do. */
const outside = Object.entries(process.env).filter(([name]) => !/^(NODE_TEST_CONTEXT|NODE_OPTIONS|GITHUB_.*)$/.test(name))
export const testEnv = { ...Object.fromEntries(outside), HOME: home, USERPROFILE: home }

export interface CliRun { readonly run: SpawnSyncReturns<string>; readonly report: Report; readonly html: string; /** One letter per added line. */ letters(file: string): string }

const LETTERS = { ran: 'R', partial: 'P', never: 'N', unsure: 'U', neutral: '.' } as const

/** The tool in a node_modules folder, where users have it. Coverage tools leave such folders out. */
export function installed(): string {
  const dist = path.join(home, 'node_modules/ranyet/dist')
  if (!fs.existsSync(dist)) { fs.cpSync('dist', dist, { recursive: true }); fs.copyFileSync('package.json', path.join(dist, '../package.json')) }
  return path.join(dist, 'cli.js')
}

/** Runs the built command line tool the way a user does. */
export function ranyet(cwd: string, command: string[], options: { /** Another copy of the tool. */ cli?: string; args?: string[]; env?: NodeJS.ProcessEnv; input?: string; timeout?: number } = {}): CliRun {
  const out = fs.mkdtempSync(path.join(home, 'out-'))
  const json = path.join(out, 'r.json')
  const html = path.join(out, 'r.html')
  const run = spawnSync(process.execPath, [options.cli ?? CLI, '--no-browser', '--json', json, '--html', html, ...(options.args ?? []), ...command], {
    cwd, encoding: 'utf8', env: { ...testEnv, ...options.env }, input: options.input ?? '', timeout: options.timeout ?? 60_000,
  })
  if (!fs.existsSync(json)) throw new Error(`No report. ${run.error ?? ''}\n${run.stdout}\n${run.stderr}`)
  const report = JSON.parse(fs.readFileSync(json, 'utf8')) as Report
  return {
    run, report, html: fs.existsSync(html) ? fs.readFileSync(html, 'utf8') : '',
    letters: (file) => (report.files.find((f) => f.path === file)?.hunks ?? []).flatMap((h) => h.rows.filter((r) => r.k === 'add').map((r) => LETTERS[r.s ?? 'neutral'])).join(''),
  }
}

export const bare = (cwd: string, command: string[], input = ''): SpawnSyncReturns<string> => spawnSync(command[0]!, command.slice(1), { cwd, encoding: 'utf8', env: testEnv, input, timeout: 60_000 })
