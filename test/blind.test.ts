import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blindIn } from '../src/blind.ts'
import { blindSpots } from '../src/run/command.ts'
import { makeRepo } from './harness.ts'

test('commands that run code out of sight', () => {
  const js = (line: string) => !!blindIn(line).js
  const python = (line: string) => !!blindIn(line).python
  for (const line of ['bun server.js', 'npx wrangler dev', 'node a.js && NODE_OPTIONS=--inspect node b.js', 'set NODE_OPTIONS=--max-old-space-size=4096&& node b.js', 'env -i node a.js', 'gosu app node server.js', 'node_modules/.bin/deno run a.ts']) assert.ok(js(line), line)
  for (const line of ['npm run dev', 'node a.js', 'cross-env NODE_OPTIONS=--inspect PORT=1 tsx server.ts', 'node src/bundle.js', 'node issue.js', 'git status', 'vite --host']) assert.ok(!js(line), line)
  for (const line of ['python -I a.py', 'python3 -E -m app', 'PYTHONPATH=src python a.py', 'env -i python a.py']) assert.ok(python(line), line)
  for (const line of ['python a.py', 'pytest -x', 'uvicorn app:app --reload', 'node -I']) assert.ok(!python(line), line)
})

test('scripts of package.json are followed to the commands behind them', () => {
  const repo = makeRepo({ 'package.json': JSON.stringify({ scripts: { dev: 'npm run a && yarn b', a: 'vite', b: 'bun server.ts', loop: 'npm run loop', fine: 'vite' } }) })
  try {
    assert.match(blindSpots(['npm', 'run', 'dev'], repo.root).js!, /bun/)
    assert.deepEqual(blindSpots(['npm', 'run', 'fine'], repo.root), {})
    assert.deepEqual(blindSpots(['npm', 'run', 'loop'], repo.root), {})
    assert.deepEqual(blindSpots(['node', 'a.js'], repo.root), {})
  } finally { repo.dispose() }
})
