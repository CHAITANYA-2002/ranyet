import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import type { Session } from './session.ts'

/** Whether Ctrl+C in a terminal reaches this process, and with it the command. */
function inForeground(): boolean {
  try {
    if (process.platform === 'linux') {
      const [, , group, , , front] = fs.readFileSync('/proc/self/stat', 'utf8').replace(/^.*\) /s, '').split(' ')
      return group === front
    }
    const [group, front] = execFileSync('ps', ['-o', 'pgid=', '-o', 'tpgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim().split(/\s+/)
    return group === front
  } catch { return !!process.stdin.isTTY }
}

/**
 * The terminal already sent Ctrl+C to the command as well. It gets the time it needs to finish, and three quick ones
 * force a stop: programs such as a Python prompt use one or two for themselves. On Windows some servers send Ctrl+C
 * to the whole console for a normal reload, so there a command that starts something new afterwards goes on.
 */
export function followInterrupts(session: Session, say: (text: string) => void): void {
  let times: number[] = []
  let hinted = false
  const force = () => { say('\nranyet: stopping your command.'); session.stopCommand('SIGKILL') }
  process.on('SIGINT', () => {
    const now = Date.now()
    times = [...times, now].slice(-10)
    const quick = (count: number, ms: number) => times.length >= count && now - times.at(-count)! <= ms
    const { life } = session
    const hangs = () => session.isRunning && session.life === life && times.at(-1) === now
    if (process.platform !== 'win32' && quick(3, 1500)) { force(); return }
    if (process.platform !== 'win32' && !inForeground()) setTimeout(() => session.interrupt(), 300) // only ranyet got it
    if (quick(10, 1500)) force() // the keys are held down
    else if (quick(3, 700)) setTimeout(() => { if (hangs()) force() }, 1500)
    else setTimeout(() => { if (!hinted && hangs()) { hinted = true; say('ranyet: your command is still running. Press Ctrl+C three times quickly to force it to stop.') } }, 2500)
  })
}
