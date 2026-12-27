/** Rules about several versions and builds of one file, tried without running anything. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { python } from './cli.ts'
import { createAnalyzer } from '../src/analyze/index.ts'
import { AWAY, Store } from '../src/engine/store.ts'
import type { ChangedFile } from '../src/git/watch.ts'
import { instrument, type Source } from '../src/instrument/instrument.ts'
import { hashText } from '../src/text.ts'

const { analyze } = createAnalyzer()
const LETTER = { ran: 'R', partial: 'P', never: 'N', unsure: 'U', neutral: '.' } as const

function setUp(text: string, file = 'a.js') {
  const store = new Store('/repo', '', analyze)
  let id = 0
  let now = text
  const change = (t: string): ChangedFile => ({ path: file, oldPath: null, status: 'untracked', text: t, baseText: '', language: 'js', twins: [] })
  const save = (t: string) => { now = t; store.update([change(t)]) }
  save(text)
  /** Loads a build and reports the markers on the given lines. */
  const load = (hits: readonly number[], built: Partial<Source> = {}, isAlive = true) => {
    const { scripts } = instrument({ url: `/repo/${file}`, code: now, map: null, ...built }, { control: store.control(), disk: { read: () => now, same: () => false }, isFresh: () => false, nextId: () => ++id })
    for (const s of scripts) {
      store.add({ t: 'script', script: `s${s.id}`, runtime: 'node', file, text: s.text, marks: s.marks })
      s.marks.forEach((m, i) => { if (m.mark === 'alive' ? isAlive : m.mark !== 'done' && hits.includes(m.at[0]!.line)) store.add({ t: 'hit', script: `s${s.id}`, mark: i, epoch: 1 }) })
    }
    return scripts
  }
  const letters = () => [...store.view()[0]!.lines.values()].map((l) => LETTER[l.state]).join('')
  return { store, save, load, letters }
}

const HANDLER = "function handle(role) {\n  const user = role\n  grant(user)\n  log(user)\n}\nhandle('admin')\n"
test('a new way out in front of a line takes its old result away', () => {
  const { save, load, letters } = setUp(HANDLER)
  load([2, 3, 4, 6])
  assert.equal(letters(), '.RRR.R')
  save(HANDLER.replace('  grant', "  if (role !== 'owner') return\n  grant"))
  assert.equal(letters(), '.RNNN.R', 'before the new code was loaded')
  load([2, 3, 7])
  assert.equal(letters().slice(0, 6), '.RRNN.')
})
test('an ordinary edit leaves the lines around it as they were', () => {
  const { save, load, letters } = setUp(HANDLER)
  load([2, 3, 4, 6])
  save(HANDLER.replace('user = role', 'user = role + 1'))
  assert.equal(letters(), '.NRR.R')
})
test('a new way out in Python', { skip: !python }, () => {
  const text = 'def handle(role):\n    user = role\n    grant(user)\nhandle(1)\n'
  const store = new Store('/repo', '', analyze)
  const save = (t: string) => store.update([{ path: 'a.py', oldPath: null, status: 'untracked', text: t, baseText: '', language: 'python', twins: [] }])
  const letters = () => [...store.view()[0]!.lines.values()].map((l) => LETTER[l.state]).join('')
  save(text)
  store.add({ t: 'script', script: 'p', runtime: 'python', file: 'a.py', text, marks: [2, 3, 4].map((line) => ({ mark: 'line' as const, type: '', guard: '', at: [{ line, col: 0, same: true }] })) })
  for (const mark of [0, 1, 2]) store.add({ t: 'hit', script: 'p', mark, epoch: 1 })
  assert.equal(letters(), '.RR.'.replace(/.$/, 'R'))
  save(text.replace('    grant', "    if role != 'owner':\n        return\n    grant"))
  assert.equal(letters(), '.RNNNR')
})
test('a changed case label takes the result of its lines away', () => {
  const text = "switch (globalThis.role) {\n  case 'admin':\n    grant()\n    break\n  case 'x':\n    grant()\n}\n"
  const { save, load, letters } = setUp(text)
  load([1, 3, 4])
  assert.equal(letters(), 'R.RR.N.')
  save(text.replace("'admin'", "'owner'"))
  assert.equal(letters(), 'R.NN.N.')
})
test('a component that only the server ran is no proof for its handlers when the browser is not followed', () => {
  const text = 'function f(a) {\n  one(a)\n  two(a)\n}\nf()\n'
  for (const [file, want] of [['a.tsx', '.RU.R'], ['a.ts', '.RN.R']] as const) {
    const { store, load, letters } = setUp(text, file)
    load([2, 5])
    store.pageMissed = AWAY
    assert.equal(letters(), want)
  }
})
test('a build that cannot follow a line is not overruled by the silence of another build', () => {
  const text = 'function f(a) {\n  one(a)\n  two(a)\n}\nf()\n'
  const { store, load, letters } = setUp(text)
  load([2, 5])
  assert.equal(letters(), '.RN.R')
  // The same file in a second build, in which nothing is known about line 3.
  const [first] = load([])
  store.add({ t: 'script', script: 'other', runtime: 'browser', file: 'a.js', text, marks: first!.marks.filter((m) => m.at[0]?.line !== 3).map(({ inside: _, ...m }) => m) })
  first!.marks.filter((m) => m.at[0]?.line !== 3).forEach((m, i) => { if (m.at[0]?.line === 2) store.add({ t: 'hit', script: 'other', mark: i, epoch: 1 }) })
  assert.equal(letters(), '.RU.R')
})
test('a script that never gave a sign of life proves nothing', () => {
  const { store, load, letters } = setUp('one()\nif (x)\n  two()\n')
  load([], {}, false)
  assert.equal(letters(), 'NNN', 'it may run in a moment')
  assert.ok(store.isWaiting())
  store.isOver = true
  assert.equal(letters(), 'UUU')
  assert.match(store.view()[0]!.why!, /no signal/)
  load([])
  assert.equal(letters(), 'NNN')
})
test('a prepared text that a tool threw away does not weaken the one that ran', () => {
  const { store, load, letters } = setUp('one()\nif (x)\n  two()\n')
  const [unused] = load([], {}, false)
  const marks = unused!.marks.map((m) => ({ ...m, guard: m.guard }))
  // Another build in the same process ran, and one in another process gave no sign.
  for (const [script, more] of [['node-1-0-7', 'x'], ['node-1-0-8', 'y']] as const) store.add({ t: 'script', script, runtime: 'node', file: 'a.js', text: 'one()\nif (x)\n  two()\n', marks: [...marks, { mark: 'quiet', type: more, guard: '', at: [] }] })
  marks.forEach((m, mark) => { if (m.mark === 'alive' || m.at[0]!.line < 3) store.add({ t: 'hit', script: 'node-1-0-8', mark, epoch: 1 }) })
  store.isOver = true
  assert.equal(letters(), 'RRU', 'the first script came from elsewhere')
  const second = setUp('one()\nif (x)\n  two()\n')
  for (const [script, more] of [['node-1-0-7', 'x'], ['node-1-0-8', 'y']] as const) second.store.add({ t: 'script', script, runtime: 'node', file: 'a.js', text: 'one()\nif (x)\n  two()\n', marks: [...marks, { mark: 'quiet', type: more, guard: '', at: [] }] })
  marks.forEach((m, mark) => { if (m.mark === 'alive' || m.at[0]!.line < 3) second.store.add({ t: 'hit', script: 'node-1-0-8', mark, epoch: 1 }) })
  second.store.isOver = true
  assert.equal(second.letters(), 'RRN')
})
test('a doubt about one version of a file ends with that version, and unreadable scripts do no harm', () => {
  const { store, save, load, letters } = setUp('one()\nif (x)\n  two()\n')
  load([1, 2])
  assert.equal(letters(), 'RRN')
  save('one()\nif (x)\n  three()\n')
  store.add({ t: 'unclear', file: 'a.js', why: 'eval', hash: hashText('one()\nif (x)\n  three()\n') })
  assert.equal(letters(), 'RRU')
  store.add({ t: 'script', script: 'bad', runtime: 'node', file: 'page.svelte', text: '<h1>{x}</h1>', marks: [] })
  store.add({ t: 'hit', script: 'bad', mark: 0, epoch: 1 })
  save('one()\nif (x)\n  four()\n')
  load([1, 2])
  assert.equal(letters(), 'RRN')
})
