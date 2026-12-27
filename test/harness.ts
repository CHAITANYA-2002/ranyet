import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Channel } from '../src/run/channel.ts'
import { agentEnv } from '../src/run/command.ts'
import { DiffReader } from '../src/git/watch.ts'
import { resolveBase } from '../src/git/repo.ts'
import { Store } from '../src/engine/store.ts'
import { createAnalyzer } from '../src/analyze/index.ts'

export interface Repo { readonly root: string; write(files: Record<string, string>): void; commit(): void; dispose(): void }

export function makeRepo(files: Record<string, string> = {}): Repo {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ld-repo-')))
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args], { cwd: root })
  const write = (all: Record<string, string>) => {
    for (const [name, text] of Object.entries(all)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
      fs.writeFileSync(path.join(root, name), text)
    }
  }
  git('init', '-q')
  write({ '.gitignore': 'node_modules\n', ...files })
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'x') }
  commit()
  return { root, write, commit, dispose: () => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch { /* Windows: a program that just ended can still hold its folder */ } } }
}

/** Runs one command under the agents and returns the store with everything it reported. */
export async function track(repo: Repo, command: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const store = new Store(repo.root, '', createAnalyzer().analyze)
  store.update(await new DiffReader(repo.root, await resolveBase(repo.root, undefined)).read())
  const channel = new Channel()
  try {
    channel.publish(store.control())
    const run = spawnSync(command, args, { cwd: repo.root, env: { ...agentEnv(channel), ...env }, encoding: 'utf8', timeout: 60_000 })
    for (const m of channel.drain()) store.add(m)
    return { store, run }
  } finally { channel.dispose() }
}

/** Verdicts for a file, one letter per changed line: R ran, P partial, N never, U unsure, . neutral. */
export function verdicts(store: Store, file: string): string {
  const view = store.view().find((f) => f.path === file)
  if (!view) return 'missing'
  const letters = { ran: 'R', partial: 'P', never: 'N', unsure: 'U', neutral: '.' } as const
  return [...view.lines.values()].map((l) => letters[l.state]).join('')
}
