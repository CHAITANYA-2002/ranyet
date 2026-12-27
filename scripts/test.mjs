/** Runs all test files, or those whose name contains one of the given words. Node 20 cannot find them by a pattern. */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'

const words = process.argv.slice(2)
const files = fs.readdirSync('test').filter((f) => f.endsWith('.test.ts') && (!words.length || words.some((w) => f.includes(w)))).map((f) => `test/${f}`)
if (!files.length) throw new Error(`No test file has ${words.join(' or ')} in its name.`)
const { status } = spawnSync(process.execPath, ['--import', 'tsx', '--test', `--test-concurrency=${Math.max(2, Math.floor(os.availableParallelism() * 0.6))}`, ...files], { stdio: 'inherit' })
process.exit(status ?? 1)
