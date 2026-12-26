/** The object that markers of planted code report to, one for each thread. */
import { HOST } from '../instrument/plant.ts'
import { scriptName, type Planter } from './planter.ts'

export function createHost(planter: Planter, name: string) {
  const arrays = new Map<number, Uint8Array>()
  const host = (id: number, size: number): Uint8Array => {
    const known = arrays.get(id)
    if (known) return known
    const script = scriptName(name, process.pid, id)
    // Only a written report counts. Near the end of the stack it can fail, and must be tried again.
    const made: Uint8Array & { hit: (i: number) => void } = Object.assign(new Uint8Array(size), {
      hit: (i: number) => { if (planter.write({ t: 'hit', script, mark: i, epoch: planter.control()?.epoch ?? 1 })) made[i] = 1 },
    })
    arrays.set(id, made)
    return made
  }
  return {
    install: (target: object): void => { try { Object.defineProperty(target, HOST, { value: host, configurable: true, enumerable: false, writable: true }) } catch { /* frozen: nothing is reported from there */ } },
    /** The program read the text of a function with these markers in it. */
    taken: (id: number, marks: number[]): void => { planter.write({ t: 'taken', script: scriptName(name, process.pid, id), marks }) },
    /** Makes every marker report again. */
    clear: (): void => { for (const a of arrays.values()) a.fill(0) },
  }
}
