import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeRepo, track, verdicts } from './harness.ts'

import { python } from './cli.ts'

const LINES: [string, string][] = [
  ['"""Module docs."""', '.'], ['import json', '.'], ['import threading', '.'], ['', '.'], ['def crash(text):', '.'], ['    """Docs."""', '.'],
  ['    data = json.loads(text)', 'R'], ['    return data["x"]', 'N'], ['', '.'], ['class Cart:', '.'], ['    size = 0', 'R'], ['    def add(self, *items):', '.'],
  ['        for item in items:', 'R'], ['            self.size += item', 'R'], ['        else:', '.'], ['            self.done = True', 'R'], ['        if self.size > 99:', 'R'], ['            raise ValueError(', 'N'],
  ['                "too big",', 'N'], ['            )', '.'], ['        elif self.size > 50:', 'R'], ['            return None', 'N'], ['        return self', 'R'], ['', '.'],
  ['try:', '.'], ['    crash("{bad")', 'R'], ['except ValueError as error:', '.'], ['    print(', 'R'], ['        "bad input",', 'R'], ['    )', '.'],
  ['finally:', '.'], ['    Cart().add(1, 2)', 'R'], ['# note', '.'], ['def work():', '.'], ['    return 1', 'R'], ['worker = threading.Thread(target=work)', 'R'], ['worker.start()', 'R'], ['worker.join()', 'R'],
]

test('python script', { skip: !python }, async () => {
  const repo = makeRepo()
  try {
    repo.write({ 'pkg/app.py': LINES.map(([l]) => l).join('\n') + '\n' })
    const { store, run } = await track(repo, python!, ['pkg/app.py'])
    assert.equal(run.stderr, '')
    const got = verdicts(store, 'pkg/app.py')
    assert.deepEqual(LINES.map(([l], i) => `${got[i]} ${l}`), LINES.map(([l, want]) => `${want} ${l}`))
  } finally { repo.dispose() }
})

test('python: long constants in front of a class or function, and long values that stop halfway', { skip: !python }, async () => {
  const lines: [string, string][] = [
    ['NAMES = [', 'R'], ['    "a",', 'R'], ['    "b",', 'R'], ['    "c",', 'R'], [']', '.'], ['class A:', '.'], ['    kinds = {', 'R'], ['        "x",', 'R'], ['        "y",', 'R'], ['    }', '.'],
    ['    def f(self):', '.'], ['        return (', 'N'], ['            1,', 'N'], ['            2,', 'N'], ['        )', '.'],
    ['try:', '.'], ['    bad = [', 'R'], ['        int("x"),', 'R'], ['        "after",', 'N'], ['    ]', '.'], ['except ValueError:', '.'], ['    pass', 'R'],
  ]
  const repo = makeRepo()
  try {
    repo.write({ 'c.py': lines.map(([l]) => l).join('\n') + '\n' })
    const got = verdicts((await track(repo, python!, ['c.py'])).store, 'c.py')
    assert.deepEqual(lines.map(([l], i) => `${got[i]} ${l}`), lines.map(([l, want]) => `${want} ${l}`))
  } finally { repo.dispose() }
})
