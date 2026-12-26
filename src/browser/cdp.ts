import WebSocket from 'ws'

type Listener = (params: any, session: string | undefined) => void

/** Minimal Chrome DevTools Protocol client with flattened sessions. */
export class Cdp {
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; method: string }>()
  private readonly listeners = new Map<string, Listener[]>()
  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data) => this.receive(JSON.parse(String(data))))
    socket.on('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('The browser was closed.'))
      this.pending.clear()
      this.emit('closed', {}, undefined)
    })
    socket.on('error', () => { /* close follows */ })
  }

  static connect(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 })
      socket.once('open', () => resolve(new Cdp(socket)))
      socket.once('error', reject)
    })
  }

  on(event: string, listener: Listener): void { this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]) }
  private emit(event: string, params: unknown, session: string | undefined): void { for (const l of this.listeners.get(event) ?? []) l(params, session) }

  private receive(m: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message: string }; sessionId?: string }): void {
    if (m.id === undefined) { this.emit(m.method!, m.params, m.sessionId); return }
    const waiting = this.pending.get(m.id)
    this.pending.delete(m.id)
    if (m.error) waiting?.reject(new Error(`${waiting.method}: ${m.error.message}`))
    else waiting?.resolve(m.result)
  }

  send<T = any>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    if (this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('The browser was closed.'))
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      this.pending.set(id, { resolve, reject, method })
      this.socket.send(JSON.stringify({ id, method, params, sessionId }))
    })
  }

  close(): void { this.socket.close() }
}
