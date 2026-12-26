/** Module hooks for tools that run theirs in a separate thread, see node-hook.ts. */
import { createHost } from './host.ts'
import { createPlanter, LOADER_IDS, type Planter } from './planter.ts'

interface Loaded { format?: string | null; source?: unknown }

// Registered twice, before and after the other tools, but ids and records must be shared.
const shared = globalThis as { ranyetPlanter?: Planter }

/** Before Node 24 every worker has a loader thread of its own, so `owner` keeps their ids apart. */
export function initialize({ dir, owner, paused }: { dir: string; owner: number; paused: Int32Array<SharedArrayBuffer> }): void {
  if (shared.ranyetPlanter) return
  try {
    const name = `node-${process.pid}-loader-${owner}`
    shared.ranyetPlanter = createPlanter(dir, name, LOADER_IDS * (1 + owner), paused)
    // Hooks of the user run in this thread as well.
    createHost(shared.ranyetPlanter, name).install(globalThis)
  } catch { /* nothing is planted */ }
}

export async function load(url: string, context: unknown, next: (url: string, context: unknown) => Promise<Loaded>): Promise<Loaded> {
  const loaded = await next(url, context)
  const { source, format } = loaded
  if (source == null || !shared.ranyetPlanter || (format && !/^(module|commonjs)(-typescript)?$/.test(format))) return loaded
  const code = typeof source === 'string' ? source : Buffer.from(source as Uint8Array).toString('utf8')
  const planted = shared.ranyetPlanter.transform(url, code)
  return planted === code ? loaded : { ...loaded, source: planted }
}
