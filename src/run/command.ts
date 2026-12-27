import { execFileSync, spawn as plainSpawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'cross-spawn'
import { blindIn, type Blind } from '../blind.ts'
import type { Channel } from './channel.ts'

export function agentEnv(channel: Pick<Channel, 'preload' | 'pythonPath'>, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...env,
    NODE_OPTIONS: [channel.preload, env.NODE_OPTIONS].filter(Boolean).join(' '),
    PYTHONPATH: [channel.pythonPath, env.PYTHONPATH].filter(Boolean).join(path.delimiter),
  }
}

/** Text of the package.json scripts that a command such as `npm run dev` stands for, with the scripts they run. */
function scriptsOf(line: string, cwd: string, depth = 0): string[] {
  let scripts: Record<string, string>
  try { scripts = (JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {} } catch { return [] }
  const names = [...line.matchAll(/\b(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:run(?:-script)?\s+)?([\w:.-]+)/g)].map((m) => m[1]!)
  return depth > 4 ? [] : names.flatMap((n) => [`pre${n}`, n, `post${n}`]).flatMap((n) => (scripts[n] ? [scripts[n], ...scriptsOf(scripts[n], cwd, depth + 1)] : []))
}

/** Reasons why code of this command can run without being seen, found before it starts. */
export function blindSpots(command: readonly string[], cwd: string): Blind {
  const line = command.join(' ')
  return [line, ...scriptsOf(line, cwd)].map(blindIn).reduce((a, b) => ({ ...b, ...a }), {})
}

/**
 * The command gets this terminal itself, not a copy of it: colours, prompts, window size and Ctrl+C work
 * as they do without ranyet.
 */
export function startCommand(command: readonly string[], cwd: string, env: NodeJS.ProcessEnv, stdio: 'inherit' | 'pipe' | 'stderr' = 'inherit'): ChildProcess {
  // Before Node 22 a program with limited file access could not even start with the agent.
  const own = command.some((w) => /^--(experimental-)?permission$/.test(w)) && parseInt(process.versions.node, 10) < 22 ? { ...env, NODE_OPTIONS: process.env.NODE_OPTIONS } : env
  const options = { cwd, env: own, stdio: (stdio === 'stderr' ? ['inherit', 2, 'inherit'] : ['inherit', stdio, stdio]) as ['inherit', 'inherit' | 'pipe', 'inherit' | 'pipe'] }
  const [first, ...rest] = command as [string, ...string[]]
  // One quoted string is a line for the shell, unless it is simply a path with spaces.
  if (!rest.length && /\s/.test(first) && !fs.existsSync(path.resolve(cwd, first))) return plainSpawn(first, { ...options, shell: true })
  return spawn(first, rest, options)
}

/** Every process with its parent. Small Linux images have no ps. */
function parents(): (readonly [number, number])[] {
  if (process.platform !== 'linux') return execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], { encoding: 'utf8' }).split('\n').map((l) => l.trim().split(/\s+/).map(Number) as [number, number])
  return fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)).flatMap((id) => {
    try {
      const stat = fs.readFileSync(`/proc/${id}/stat`, 'utf8') // "id (name) state parent ...", and the name may contain anything
      return [[Number(id), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])] as const]
    } catch { return [] }
  })
}

/** Ids of a process and everything it started, children first. */
function family(pid: number): number[] {
  const rows = parents()
  const below = (id: number): number[] => [...rows.filter(([, parent]) => parent === id).flatMap(([child]) => below(child)), id]
  return below(pid)
}

export function stopCommand(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): void {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
  if (process.platform === 'win32') { try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }) } catch { /* already gone */ } return }
  let ids = [child.pid]
  try { ids = family(child.pid) } catch { /* no list: stop at least the command itself */ }
  for (const id of ids) try { process.kill(id, signal) } catch { /* already gone */ }
}

export const exitCode = (code: number | null, signal: NodeJS.Signals | null): number => code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 0)
