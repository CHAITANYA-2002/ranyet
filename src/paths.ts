import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Folder with the built files. Sources run through tsx use the last build's agents. */
const here = path.dirname(fileURLToPath(import.meta.url))
export const DIST = path.basename(here) === 'src' ? path.join(here, '..', 'dist') : here
export const NODE_HOOK = path.join(DIST, 'node-hook.cjs')
export const PYTHON_DIR = path.join(DIST, 'python')
