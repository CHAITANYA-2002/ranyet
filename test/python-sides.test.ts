/** Python: sides of conditions on one line, and errors that end the program or not. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { python, ranyet } from './cli.ts'
import { makeRepo } from './harness.ts'

const minor = python ? Number(spawnSync(python, ['-c', 'import sys; print(sys.version_info[1])'], { encoding: 'utf8' }).stdout) : 0
/** Each line starts with the wanted letter. `old`: letter for a Python that reports lines only. */
function check(name: string, spec: string, more: { readonly old?: string; readonly errors?: readonly string[]; readonly skip?: string | false } = {}): void {
  test(`Python: ${name}`, { skip: more.skip || (!python && 'no Python') }, () => {
    const rows = spec.replace(/^\n/, '').replace(/\n\s*$/, '').split('\n')
    const repo = makeRepo()
    try {
      repo.write({ 'a.py': rows.map((r) => r.slice(2)).join('\n') + '\n' })
      const { letters, report, run } = ranyet(repo.root, [python!, 'a.py'])
      const want = minor < 11 && more.old ? more.old : rows.map((r) => r[0]).join('')
      const got = letters('a.py')
      assert.deepEqual(rows.map((r, i) => `${got[i]} ${r.slice(2)}`), rows.map((r, i) => `${want[i]} ${r.slice(2)}`), run.stderr)
      if (more.errors) assert.deepEqual(report.files[0]!.hunks.flatMap((h) => h.rows).flatMap((r) => (r.e ? [`${r.n} ${r.e}`] : [])), more.errors)
    } finally { repo.dispose() }
  })
}

check('sides of conditions', `
. def fee(age, member):
P     price = 100 if age > 12 else 50
P     if member or age > 60:
R         price = 80
P     if age < 0: return "bad"
P     big = [x * 2 for x in range(3) if x > 5]
R     y = (price
R          if member
N          else 7)
P     return big and (y or [])
. def word(x):
P     return "yes" if x else "no"
. def both(x):
R     return "yes" if x else "no"
R print(fee(20, True), word(1), both(1), both(0))
P é = "ü" if word(1) == "no" else "ö"
R print({k: v for k, v in [("a", 1)]}, 1 and 2, any(x for x in [1]))
P late = lambda k: k if k else 1
R late(1)
P print(sorted([3, 1], key=lambda k: k if k else 1))
`, { old: '.RRRURRRUR.R.RRRRRRR' })

check('a side that the compiler joins with the return', `
. def same(x):
P     return 1 if x else 1
. def other(x):
P     return None if x else 0
. def loop(items):
R     for i in items:
P         if i and i > 1: continue
R         print(i or "zero")
. def text(s):
R     return (s.strip()
R             or None)
R print(same(1), other(0), loop([0, 1]), text(" "))
`, { old: '.R.R.RUR.RRR' })

check('sides that go over several lines', `
. def load(x):
N     print("load", x)
N     return x
. def rows(items):
P     return [dict(
N         id=load(i),
N         size=2,
R     ) for i in items]
. def pick(ready):
P     x = load(
N         "a",
R     ) if ready else None
R     return x
. def active(items):
R     found = [
N         r
R         for r in items
N         if load(r)
.     ]
R     return found
. def check(ok):
R     assert ok, (
N         "bad: %s" % load(1)
.     )
R     return ok
R rows([])
R pick(False)
R active([])
R check(True)
`, { skip: minor < 11 && 'older versions tell lines only' })

check('bodies on the line of their header', `
P def one(x): return load(1) if x else 2
N def load(x): return x
. def run(cmd):
R     try: return int(cmd)
N     except TypeError: return load(1)
R     except ValueError: return 0
. def multi(a, b):
R     if (a and
P             b): load(2)
R     return 1
. def both(p, q):
P     return (load(3) if p else 2) if q else 3
R one(0)
R run("abc")
R multi(1, 0)
R both(False, True)
R both(False, False)
`, { skip: minor < 11 && 'older versions tell lines only' })

test('Python: the text of a file that runs under another name is no proof', { skip: !python && 'no Python' }, () => {
  const repo = makeRepo()
  try {
    repo.write({ 'plugin.py': 'print("plugin ran")\ndef f():\n    return 1\nf()\n', 'other.py': 'print("not used at all here")\n', 'm.py': 'exec(open("plugin.py").read())\nfor i in range(5):\n    eval("i * 2 + 1")\n' })
    const { letters, report } = ranyet(repo.root, [python!, 'm.py'])
    assert.equal(letters('plugin.py'), 'U.UU')
    assert.match(report.files.find((f) => f.path === 'plugin.py')!.why!, /under another name/)
    assert.equal(letters('other.py'), 'N')
  } finally { repo.dispose() }
})

check('a debugger or tracer that joins', `
. import sys
. def price(vip):
R     return 5 if vip else 10
. def trace(frame, event, arg):
U     return None
R price(False)
R sys.settrace(trace)
R price(True)
R sys.settrace(None)
`, { skip: minor < 12 && 'before 3.12 single instructions are left to the other tracer' })

test('Python: errors that are caught do not keep anything alive', { skip: !python && 'no Python' }, () => {
  const code = `class Res:
    def __init__(self, i): self.i = i
    def __del__(self): print("freed", self.i)
def use(i):
    r = Res(i)
    raise ValueError(i)
for i in range(3):
    try:
        use(i)
    except ValueError:
        pass
    print("after", i)
total = 0
for word in ["1", "x", "2", "y"]:
    try:
        total += int(word)
    except ValueError:
        total += 0
`
  const repo = makeRepo()
  try {
    repo.write({ 'a.py': code })
    const { run, report } = ranyet(repo.root, [python!, 'a.py'])
    assert.equal(run.stdout.replace(/\r/g, ''), 'freed 0\nafter 0\nfreed 1\nafter 1\nfreed 2\nafter 2\n')
    assert.deepEqual(report.files.flatMap((f) => f.hunks).flatMap((h) => h.rows).filter((r) => r.e), [])
  } finally { repo.dispose() }
})

check('a loop that runs long before the other side comes', `
R count = 0
R for i in range(60000):
R     count += 1 if i % 2 else 2
R     count += 1 if i < 59999 else 2
R print(count)
`)

check('errors that the program catches are no crash', `
. import json
. def load(text):
.     try:
R         return json.loads(text)
.     except ValueError:
R         return []
. class Quiet:
R     def __enter__(self): return self
R     def __exit__(self, *error): return True
. def risky():
R     raise RuntimeError("caught")
R print(load("{bad"))
R with Quiet():
R     risky()
R print("done")
`, { errors: [] })

check('a crash is named once, where it began', `
. def deep(x):
R     return 10 / x
. def middle(x):
R     y = deep(x)
N     return y
. try:
R     deep(0)
. except ZeroDivisionError:
R     pass
R middle(0)
N print("never")
`, { errors: ['2 ZeroDivisionError: division by zero'] })

check('an error in a task and in a thread', `
. import asyncio, threading
. async def job():
R     raise KeyError("task")
. async def main():
.     try:
R         await asyncio.create_task(job())
.     except KeyError:
R         print("handled")
. def work():
R     raise OSError("thread")
R asyncio.run(main())
R t = threading.Thread(target=work)
R t.start()
R t.join()
`, { errors: ['10 OSError: thread'] })
