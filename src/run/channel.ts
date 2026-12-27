import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AgentNote, BlurRecord, Control, HitRecord, ScriptRecord, TakenRecord, ThrowRecord, UnclearRecord } from '../types.ts'
import { PYTHON_DIR } from '../paths.ts'
import { preloadOption } from './preload.ts'

export type Message = ({ t: 'script' } & ScriptRecord) | ({ t: 'hit' } & HitRecord) | ({ t: 'taken' } & TakenRecord) | ({ t: 'blur' } & BlurRecord) | ({ t: 'throw' } & ThrowRecord) | ({ t: 'unclear' } & UnclearRecord) | ({ t: 'note' } & AgentNote)

const PREFIX = 'ranyet-'

/** Removes folders left behind by a ranyet that was killed. */
function sweep(): void {
  for (const name of fs.readdirSync(os.tmpdir())) {
    if (!name.startsWith(PREFIX)) continue
    const folder = path.join(os.tmpdir(), name)
    try {
      const owner = Number(fs.readFileSync(path.join(folder, 'owner'), 'utf8'))
      try { process.kill(owner, 0) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') fs.rmSync(folder, { recursive: true, force: true }) }
    } catch { /* not ours, or in use */ }
  }
}

/** File-based link to the agents. Appends survive crashes and hard kills, which sockets would not. */
export class Channel {
  readonly dir: string
  /** Option for NODE_OPTIONS that loads the agent. */
  readonly preload: string
  readonly pythonPath: string
  private readonly spool: string
  private readonly offsets = new Map<string, number>()
  private last = ''
  private closed = false
  /** Something of the exchange was lost, so silence is no longer proof. */
  broken = false

  constructor() {
    try { sweep() } catch { /* only tidying up */ }
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX))
    this.spool = path.join(this.dir, 'spool')
    this.preload = preloadOption(this.dir)
    this.pythonPath = path.join(this.dir, 'python')
    fs.mkdirSync(this.spool)
    fs.mkdirSync(this.pythonPath)
    fs.writeFileSync(path.join(this.dir, 'owner'), String(process.pid))
    // The folder is written into this file, because some task runners drop unknown environment variables.
    // Old syntax on purpose: any Python of the user's command may load it.
    fs.writeFileSync(path.join(this.pythonPath, 'sitecustomize.py'), [
      'import sys', `_agent = ${JSON.stringify(PYTHON_DIR)}`, 'try:', '    sys.path.insert(0, _agent)', '    try:', '        import ranyet_trace', '    finally:', '        sys.path.remove(_agent)',
      `    ranyet_trace.boot(${JSON.stringify(this.dir)}, __file__)`, 'except BaseException:', '    pass', '',
    ].join('\n'))
  }

  publish(control: Control): void {
    if (this.closed) return
    const json = JSON.stringify(control)
    if (json === this.last) return
    const target = path.join(this.dir, 'control.json')
    const draft = `${target}.tmp`
    try {
      fs.writeFileSync(draft, json)
      try { fs.renameSync(draft, target) } catch { fs.writeFileSync(target, json) } // Windows: a reader holds the file open
      this.last = json
    } catch { this.broken = true }
  }

  /** New messages since the last call. A half-written last line is left for next time. */
  drain(): Message[] {
    if (this.closed) return []
    let names: string[]
    try { names = fs.readdirSync(this.spool) } catch { this.broken = true; return [] }
    return names.flatMap((name) => {
      try { return this.read(name) } catch { this.broken = true; return [] }
    })
  }
  private read(name: string): Message[] {
    const file = path.join(this.spool, name)
    const from = this.offsets.get(name) ?? 0
    const { size } = fs.statSync(file)
    if (size <= from) return []
    const buffer = Buffer.alloc(size - from)
    const fd = fs.openSync(file, 'r')
    try { fs.readSync(fd, buffer, 0, buffer.length, from) } finally { fs.closeSync(fd) }
    const end = buffer.lastIndexOf(10) + 1
    this.offsets.set(name, from + end)
    return buffer.subarray(0, end).toString('utf8').split('\n').filter(Boolean).flatMap((line): Message[] => {
      try { return [JSON.parse(line) as Message] } catch { this.broken = true; return [] }
    })
  }

  dispose(): void { this.closed = true; try { fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 3 }) } catch { /* swept next time */ } }
}
