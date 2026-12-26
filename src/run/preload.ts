import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NODE_HOOK } from '../paths.ts'
import { toPosix } from '../text.ts'

/**
 * Loaded by every Node process of the user's command, first of all. Node refuses to start when a file named in
 * NODE_OPTIONS is missing, and background processes can outlive ranyet. So this file always stays, and the
 * folder of the run is written into its path instead: `.../run-<folder>/../<file>`. Task runners that drop
 * unknown environment variables cannot lose it there. Old syntax on purpose: any Node may load it.
 */
const SCRIPT = `try { (function () {
  var major = parseInt(process.versions.node, 10)
  if (major < 18 || process.versions.bun || process.versions.deno) return
  var workers = require('worker_threads')
  var options = process.execArgv.concat(process.env.NODE_OPTIONS || '').join(' ')
  if (!workers.isMainThread && !workers.parentPort) {
    // Node's own thread for module hooks. It would run every --require of the user a second time.
    if (/--(experimental-)?loader/.test(options)) return
    var Module = require('module'), load = Module._load
    Module._load = function (name, parent) { return parent && parent.id === 'internal/preload' ? {} : load.apply(this, arguments) }
    return
  }
  var found = /--require "?([^"]*\\/run-([\\w-]+)\\/\\.\\.\\/[^"\\s]+)"?/.exec(options)
  if (!found) return
  var folder = Buffer.from(found[2].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()
  if (require('fs').existsSync(folder)) require(${JSON.stringify(NODE_HOOK)}).start(folder, '--require "' + found[1] + '"')
})() } catch (e) {}
`

/** Coverage tools leave out what is in a node_modules folder. */
const FOLDER = 'node_modules/ranyet-hook'

/** Other users of the computer, such as the one that a container switches to, cannot read the home folder of root. */
const places = (fallback: string): string[] => [...(process.getuid?.() === 0 ? [path.join(os.tmpdir(), 'ranyet-hook')] : []), path.join(os.homedir(), '.ranyet'), fallback]

/** Writes the file where it can stay and returns the `--require` option for this run. */
export function preloadOption(run: string): string {
  const name = `${createHash('sha1').update(SCRIPT).digest('hex').slice(0, 12)}.cjs`
  for (const place of places(run)) {
    const file = path.join(place, FOLDER, name)
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== SCRIPT) {
        const draft = `${file}.${randomBytes(4).toString('hex')}`
        fs.writeFileSync(draft, SCRIPT)
        fs.renameSync(draft, file)
      }
      return `--require "${toPosix(path.dirname(file))}/run-${Buffer.from(run).toString('base64url')}/../${name}"`
    } catch { /* not writable: next one */ }
  }
  return ''
}
