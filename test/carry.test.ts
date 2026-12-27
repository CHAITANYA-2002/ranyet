/** Results of an earlier run count only for code that still runs under the same conditions. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hashText } from '../src/text.ts'
import { createAnalyzer } from '../src/analyze/index.ts'
import { Store } from '../src/engine/store.ts'
import { python, pythonMinor } from './cli.ts'

const analyzer = createAnalyzer()
/**
 * Every line of the first text counts as run. Then the text changes, and nothing runs again.
 * The second text has the wanted letter in front of each line: R keeps its result, N does not, `.` cannot run.
 */
function edited(name: string, file: string, before: string, spec: string): void {
  test(name, { skip: file.endsWith('.py') && (!python ? 'no Python' : /^ *match /m.test(before) && pythonMinor < 10 && 'this Python has no match') }, () => {
    const language = file.endsWith('.py') ? 'python' as const : 'js' as const
    const rows = spec.replace(/^\n/, '').replace(/\n\s*$/, '').split('\n')
    const change = (text: string) => ({ path: file, oldPath: null, status: 'untracked' as const, text, baseText: '', language, twins: [] })
    const old = before.replace(/^\n/, '').replace(/\n\s*$/, '')
    const analysis = analyzer.analyze(file, old, language)!
    assert.ok(analysis, 'the first text cannot be read')
    const store = new Store('/x', '', analyzer.analyze)
    store.update([change(old)])
    const marks = analysis.regions.filter((r) => r.kind !== 'none').map((r) => ({ mark: r.end.line > r.start.line && r.kind === 'statement' ? 'done' as const : 'start' as const, type: r.type, guard: r.guard, at: [{ ...r.start, same: true, ...(language === 'python' && r.type && r.type !== 'body' && r.type !== 'assert' ? { end: r.end } : {}) }] }))
    store.add({ t: 'script', script: 'node-1-0-1', runtime: language === 'python' ? 'python' : 'node', file, text: old, marks })
    marks.forEach((_, mark) => store.add({ t: 'hit', script: 'node-1-0-1', mark, epoch: 1 }))
    const letters = (text: string) => { store.update([change(text)]); return [...store.view()[0]!.lines.values()].map((l) => ({ ran: 'R', partial: 'P', never: 'N', unsure: 'U', neutral: '.' })[l.state]).join('') }
    assert.match(letters(old), /^[R.]+$/, 'everything ran at first')
    const next = rows.map((r) => r.slice(2)).join('\n')
    const got = letters(next)
    assert.deepEqual(rows.map((r, i) => `${got[i]} ${r.slice(2)}`), rows)
    assert.equal(hashText(next).length, 40)
  })
}

const PAY = 'def pay(paid):\n    if paid:\n        print("thanks")\n        print("sent")\npay(True)'
edited('Python: a line that stands under else now', 'a.py', PAY, `
. def pay(paid):
R     if paid:
R         print("thanks")
.     else:
N         print("sent")
R pay(True)`)
edited('Python: another condition', 'a.py', PAY, `
. def pay(paid):
N     if not paid:
N         print("thanks")
N         print("sent")
R pay(True)`)
edited('Python: a new line above, with a comment, changes nothing', 'a.py', PAY, `
. def pay(paid):
.     # about money
N     log(paid)
R     if paid:
.         # say thanks
R         print("thanks")
R         print("sent")
R pay(True)`)
edited('Python: a line that stands under except now', 'a.py', 'try:\n    a()\n    b()\nfinally:\n    c()', `
. try:
R     a()
. except ValueError:
N     b()
. finally:
R     c()`)
edited('Python: another case, and a function with another name', 'a.py', 'def f(x):\n    match x:\n        case "go":\n            a()\n        case "stop":\n            b()\n    return x\nf(1)', `
. def f(x):
R     match x:
.         case "run":
N             a()
.         case "stop":
R             b()
R     return x
R f(1)`)
edited('Python: a function with another name', 'a.py', 'def total(a):\n    s = a\n    return s\ntotal(1)', `
. def average(a):
N     s = a
N     return s
R total(1)`)
edited('Python: a new way out in front', 'a.py', 'def f(items):\n    print("saving")\n    return len(items)\ndef g(x):\n    print("a")\nf([])', `
. def f(items):
N     if not items: return 0
N     print("saving")
N     return len(items)
. def g(x):
N     assert x > 5
N     print("a")
R f([])`)
edited('Python: the condition stands on another line', 'a.py', 'y = (\n    a()\n    if x\n    else b()\n)\nz = 1', `
. y = (
N     a()
N     if not x
N     else b()
. )
R z = 1`.replace('. y = (', 'N y = ('))

edited('the condition stands on another line', 'a.js', "const ok =\n  admin &&\n  console.log('refund')\nconst z = 1", `
N const ok =
N   paid &&
N   console.log('refund')
R const z = 1`)
edited('a condition above a chain', 'a.js', 'const theme =\n  dark\n    ? a()\n    : b()', `
N const theme =
N   !dark
N     ? a()
N     : b()`)
edited('another label above a case', 'a.js', "function f(x) {\n  switch (x) {\n    case 'go':\n    case 'run':\n      work()\n      break\n    case 'stop':\n      halt()\n  }\n}\nf('go')", `
. function f(x) {
R   switch (x) {
.     case 'walk':
.     case 'run':
N       work()
N       break
.     case 'stop':
R       halt()
.   }
. }
R f('go')`)
edited('functions, methods and routes with another name', 'a.js', "function total(a) {\n  return a\n}\nclass Cart {\n  add(x) {\n    this.x = x\n  }\n}\nconst routes = {\n  '/users': () => {\n    list()\n  },\n}\non(\n  'save',\n  () => {\n    store()\n  },\n)", `
. function average(a) {
N   return a
. }
. class Cart {
.   remove(x) {
N     this.x = x
.   }
. }
N const routes = {
N   '/admin': () => {
N     list()
.   },
. }
N on(
N   'delete',
.   () => {
N     store()
.   },
. )`)
edited('a function that got the body of another one', 'a.js', 'function a() {\n  one()\n}\na()', `
. function a() {
N   two()
. }
. function b() {
N   one()
. }
R a()`)
edited('a new way out, also in front of a callback', 'a.js', 'function f(items) {\n  items.forEach((i) => {\n    console.log(i)\n  })\n}\nf([1])', `
. function f(items) {
N   return
N   items.forEach((i) => {
N     console.log(i)
.   })
. }
R f([1])`)
edited('swapped sides, and what stands beside a change', 'a.js', 'if (a) {\n  one()\n  two()\n} else {\n  three()\n}\nlast()', `
R if (a) {
N   three()
. } else {
N   one()
N   two()
. }
R last()`)
edited('one changed line keeps everything else', 'a.js', "import x from 'x'\nconst a = 1\nfunction f(b) {\n  const c = b\n  if (c) {\n    d()\n  }\n  return c\n}\nf(a)", `
. import x from 'x'
R const a = 1
. function f(b) {
.   // a note
N   const c = b + 1
R   if (c) {
R     d()
.   }
R   return c
. }
R f(a)`)
edited('the end of the program moved up', 'a.js', 'one()\ntwo()', `
R one()
N process.exit(0)
N two()`)
