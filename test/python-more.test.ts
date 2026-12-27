import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { makeRepo, type Repo } from './harness.ts'
import { bare, ranyet, python } from './cli.ts'
import { createAnalyzer } from '../src/analyze/index.ts'
import { Store } from '../src/engine/store.ts'
import { resolveBase } from '../src/git/repo.ts'
import { DiffReader } from '../src/git/watch.ts'
import { Channel } from '../src/run/channel.ts'
import { agentEnv } from '../src/run/command.ts'

const PY = { skip: !python }
const [major, minor] = (python ? spawnSync(python, ['-c', 'import sys; print(*sys.version_info[:2])'], { encoding: 'utf8' }).stdout : '0 0').split(' ').map(Number) as [number, number]
const before = (n: number): boolean => major === 3 && minor < n

const check = (name: string, options: { skip?: boolean }, body: (repo: Repo) => void | Promise<void>, committed: Record<string, string> = {}) =>
  test(name, options, async () => {
    const repo = makeRepo(committed)
    // Files that were saved a moment ago are always followed.
    for (const f of Object.keys(committed)) fs.utimesSync(path.join(repo.root, f), 1e9, 1e9)
    try { await body(repo) } finally { repo.dispose() }
  })
/** One row per line of code, so that a failure shows the code. The first letter is what is wanted. */
const rows = (text: string): [string, string][] => text.trim().split('\n').map((l) => [l.trimStart().slice(0, 1), l.trimStart().slice(2)])
const code = (all: [string, string][]): string => all.map(([, l]) => l).join('\n') + '\n'
const same = (all: [string, string][], got: string): void => assert.deepEqual(all.map(([, l], i) => `${got[i]} ${l}`), all.map(([want, l]) => `${want} ${l}`))

// ---- several texts of one file
const RELOAD = `import importlib, pathlib, time
import mod
from mod import f as old
print(mod.f("user"))
p = pathlib.Path("mod.py")
p.write_text(NEW)
importlib.invalidate_caches()
importlib.reload(mod)
print(mod.f("user"))
`
const CLEAN = { 'mod.py': 'def f(kind):\n    return "ok"\ndef quiet():\n    return "old"\n', 'other.py': 'x = 1\n' }

check('a file that was unchanged at the start, edited and reloaded', PY, (repo) => {
  const next = 'def f(kind):\n    label = "NEW " + kind\n    return label\ndef quiet():\n    return "new"\n'
  repo.write({ 'other.py': 'x = 2\n', 'main.py': RELOAD.replace('NEW', JSON.stringify(next)) })
  const r = ranyet(repo.root, [python!, 'main.py'])
  assert.match(r.run.stdout, /ok[^]*NEW user/)
  assert.equal(r.letters('mod.py'), 'RRN')
}, CLEAN)

check('the old code of a reloaded file does not count for the new text', PY, (repo) => {
  // Only the constants differ, and the old function runs for the first time after the reload.
  const next = 'def f(kind):\n    return "ok"\ndef quiet():\n    return "new"\n'
  const main = RELOAD.replace('NEW', JSON.stringify(next)).replace('f as old', 'quiet as old') + 'print(old())\n'
  repo.write({ 'other.py': 'x = 2\n', 'main.py': main })
  const r = ranyet(repo.root, [python!, 'main.py'])
  assert.match(r.run.stdout, /old\s*$/)
  assert.equal(r.letters('mod.py'), 'N')
}, CLEAN)

check('a file that was changed at the start: old constants do not count for the new text either', PY, (repo) => {
  repo.write({
    'mod.py': 'def a():\n    return "one"\n',
    'main.py': 'import importlib, mod\nfrom mod import a\nopen("mod.py", "w").write("def a():\\n    return \\"two!\\"\\n")\nimportlib.invalidate_caches()\nimportlib.reload(mod)\nprint(a())\n',
  })
  const r = ranyet(repo.root, [python!, 'main.py'])
  assert.match(r.run.stdout, /one/)
  assert.equal(r.letters('mod.py'), '.N')
})

/** Compiles the way Streamlit does: the syntax tree is changed first, and every save runs in the same process. */
const LIVE = `import ast, time
class Magic(ast.NodeTransformer):
    def visit_Expr(self, node):
        call = ast.Call(ast.Name("show", ast.Load()), [node.value], [])
        return ast.copy_location(ast.Expr(ast.copy_location(call, node)), node)
def run():
    tree = ast.fix_missing_locations(Magic().visit(ast.parse(open("app.py").read(), "app.py")))
    exec(compile(tree, "app.py", "exec"), {"show": lambda v: None, "__name__": "app"})
def save(old, new):
    text = open("app.py").read()
    with open("app.py", "w", newline="") as out:
        out.write(text.replace(old, new))
run()
save('mode = "user"\\n', 'mode = "user"\\nprint("new line")\\n')
run()
save('return 1', 'more = 2\\n    return more')
run()
`
check('Streamlit: later texts of a file whose syntax tree is changed before it runs', PY, (repo) => {
  repo.write({ 'live.py': LIVE, 'app.py': 'def f():\n    return 1\nmode = "user"\nif mode == "admin":\n    print("deleted")\nprint(f())\n' })
  const r = ranyet(repo.root, [python!, 'live.py'])
  assert.equal(r.run.stdout.replace(/\r/g, ''), '1\nnew line\n1\nnew line\n2\n')
  same(rows(`
    . def f():
    R     more = 2
    R     return more
    R mode = "user"
    R print("new line")
    R if mode == "admin":
    N     print("deleted")
    R print(f())`), r.letters('app.py'))
})

// ---- subinterpreters
check('subinterpreters do not mix up their files', { skip: !python || before(14) }, (repo) => {
  repo.write({
    'moda.py': 'def f(x):\n    return x\ndef late(x):\n    y = x\n    return y\n',
    'modb.py': 'def f(x):\n    return x\ndef late(x):\n    y = x\n    return y\n',
    'main.py': 'from concurrent.futures import InterpreterPoolExecutor\nimport moda, modb\nif __name__ == "__main__":\n    moda.f(0)\n    with InterpreterPoolExecutor(1) as pool:\n        print(pool.submit(modb.f, 1).result())\n    print(moda.late(5))\n',
  })
  const r = ranyet(repo.root, [python!, 'main.py'])
  assert.equal(r.run.stdout.replace(/\r/g, ''), '1\n5\n')
  assert.equal(r.letters('moda.py'), '.R.RR')
  assert.equal(r.letters('modb.py'), '.R.NN')
})

// ---- debuggers
/** Python 3.13 stops on the line after breakpoint() instead of on it as soon as any tool uses sys.monitoring. */
const sameStop = minor !== 13
const DEBUGGED = `
  . def inner(n):
  R     m = n * 2
  R     return m
  . def outer():
  R     a = 1
  R     breakpoint()
  R     b = 2
  R     c = inner(b)
  R     if c > 99:
  N         print("never")
  R     print("after", a + c)
  R outer()
  R print("done")`
for (const [name, input] of Object.entries({ c: 'c\n', 'n, n, c': 'n\nn\nc\n', 'step in and out': 's\ns\ns\ns\nr\nn\nn\nc\n', 'a breakpoint': 'b 3\nc\np m\nn\nn\nn\nc\n', 'n until the function ends': 'n\n'.repeat(6) + 'c\n' })) {
  check(`breakpoint(), then ${name}`, PY, (repo) => {
    const all = rows(DEBUGGED)
    repo.write({ 'a.py': code(all) })
    const plain = bare(repo.root, [python!, 'a.py'], input)
    const r = ranyet(repo.root, [python!, 'a.py'], { input })
    if (sameStop) assert.ok(r.run.stdout.includes(plain.stdout), `${r.run.stdout}\n--- without ranyet:\n${plain.stdout}`)
    same(all, r.letters('a.py'))
  })
}

check('breakpoint() in a loop whose lines were all seen', PY, (repo) => {
  const all = rows(`
    . def f():
    R     for i in range(4):
    R         x = i
    R         if i == 2: breakpoint()
    R     return x
    R print(f())`)
  repo.write({ 'a.py': code(all) })
  const input = 'n\nn\np i\nn\nc\n'
  const plain = bare(repo.root, [python!, 'a.py'], input)
  const r = ranyet(repo.root, [python!, 'a.py'], { input })
  if (sameStop) assert.ok(r.run.stdout.includes(plain.stdout), `${r.run.stdout}\n--- without ranyet:\n${plain.stdout}`)
  assert.doesNotMatch(r.letters('a.py'), /N/)
})

check("another tracer gets the same events as without ranyet, and none after it was switched off", PY, (repo) => {
  repo.write({ 'a.py': `import sys, threading
seen = []
def tracer(frame, event, arg):
    if frame.f_code.co_filename.endswith("a.py"):
        seen.append((frame.f_code.co_name, event, frame.f_lineno))
    return tracer
def g(n):
    for i in range(n):
        n += i
    return n
def f():
    a = g(2)
    sys.settrace(tracer)
    b = g(3)
    sys.settrace(None)
    c = g(4)
    return a + b + c
print(f(), sys.gettrace())
threading.settrace(tracer)
t = threading.Thread(target=g, args=(2,)); t.start(); t.join()
threading.settrace(None)
print(g(1))
print(seen)
` })
  const r = ranyet(repo.root, [python!, 'a.py'])
  const plain = bare(repo.root, [python!, 'a.py']).stdout
  assert.ok(r.run.stdout.includes(plain), r.run.stdout + plain)
  // Python never traces a tracer, so before 3.12 the lines of `tracer` itself cannot be seen.
  assert.doesNotMatch(r.letters('a.py').slice(6), /[NU]/)
})

check('a tracer that takes over a running function hides its lines, which is no proof that they did not run', PY, (repo) => {
  repo.write({ 'a.py': 'import sys\ndef t(*_):\n    return t\ndef f():\n    sys._getframe().f_trace = t\n    a = 1\n    sys.settrace(t)\n    sys.settrace(None)\n    return a\nprint(f())\n' })
  const letters = ranyet(repo.root, [python!, 'a.py']).letters('a.py')
  assert.match(letters.slice(3), before(12) ? /^\.R[RU]{4}R$/ : /^\.RRRRRR$/)
})

check('a stack overflow that the program catches', PY, (repo) => {
  repo.write({ 'a.py': 'hits = 0\ndef parse(n):\n    global hits\n    try:\n        return parse(n + 1)\n    except RecursionError:\n        hits += 1\n        return fallback(n)\ndef fallback(n):\n    return n > 0\nprint(parse(0), hits > 0)\n' })
  const r = ranyet(repo.root, [python!, 'a.py'])
  assert.match(r.run.stdout, /True True/)
  assert.doesNotMatch(r.letters('a.py'), /N/)
})

// The work is in a function of its own: in Python 3.13 the jump back of a `while` does not belong to the `try` around it,
// and an error that arrives there is not caught, with or without ranyet.
const RING = `import json, random, signal, sys, time
class Late(TimeoutError): pass
def ring(*_):
    raise Late()
signal.signal(signal.SIGALRM, ring)
def until_it_rings(work, delay=0.001):
    signal.setitimer(signal.ITIMER_REAL, delay)
    until = time.time() + 20
    while time.time() < until:
        work()
    sys.exit("The error never arrived.")
`
const NO_ALARM = { skip: !python || process.platform === 'win32' }
const rings = (repo: Repo, program: string): ReturnType<typeof ranyet> => {
  repo.write({ 'a.py': RING + program })
  return ranyet(repo.root, [python!, 'a.py'])
}

check('a signal handler that raises: the error reaches the program every time', NO_ALARM, (repo) => {
  const { stdout, stderr } = rings(repo, `caught = 0
for i in range(200):
    scope = {}
    text = "".join("def f%d(): return %d\\n" % (n, n) for n in range(200))
    exec(compile(text, __file__, "exec"), scope)
    def work():
        for n in range(200): scope["f%d" % n]()
    try:
        until_it_rings(work)
    except Late:
        caught += 1
print("caught", caught)
`).run
  assert.match(stdout + stderr, /caught 200/)
})

check('a signal handler that raises while a function ends with another error', NO_ALARM, (repo) => {
  const { stdout, stderr } = rings(repo, `def fail():
    raise ValueError(1)
def work():
    try:
        fail()
    except ValueError:
        pass
caught = 0
for i in range(200):
    try:
        until_it_rings(work)
    except Late:
        caught += 1
print("caught", caught)
`).run
  assert.match(stdout + stderr, /caught 200/)
})

check('a signal handler that raises while code without a file starts', NO_ALARM, (repo) => {
  const { stdout, stderr } = rings(repo, `def work():
    exec(compile("a = 1", "<text>", "exec"), {})
caught = 0
for i in range(200):
    try:
        until_it_rings(work)
    except Late:
        caught += 1
print("caught", caught)
`).run
  assert.match(stdout + stderr, /caught 200/)
})

check('a signal handler that raises while results are written: later results still count', NO_ALARM, (repo) => {
  const many = Array.from({ length: 1000 }, (_, n) => `def f${n}():\n    return ${n}\n`).join('')
  const r = rings(repo, `${many}done = []
def work():
    while rest:
        f = rest.pop()
        f()
        done.append(f.__code__.co_firstlineno + 1)
for n in range(990):
    rest = [globals()["f%d" % n]]
    try:
        until_it_rings(work, random.uniform(0.00001, 0.0006))
    except Late:
        pass
rest = [globals()["f%d" % n] for n in range(990, 1000)]
work()
print(json.dumps(done))
`)
  const letters = r.letters('a.py')
  const done = JSON.parse(r.run.stdout) as number[]
  assert.ok(done.length >= 10)
  assert.deepEqual(done.filter((line) => letters[line - 1] === 'N'), [])
  // Python up to 3.11 switches tracing off after such an error. From then on ranyet cannot tell.
  if (!before(12)) assert.deepEqual(done.filter((line) => letters[line - 1] !== 'R'), [])
})

check('"Clear the lights" while a loop is running whose lines were all seen', PY, async (repo) => {
  repo.write({ 'a.py': 'import os, time\ndef work(n):\n    return n + 1\nn = 0\nend = time.time() + 20\nwhile not os.path.exists("stop") and time.time() < end:\n    n = work(n)\n    time.sleep(0.01)\n' })
  const store = new Store(repo.root, '', createAnalyzer().analyze)
  store.update(await new DiffReader(repo.root, await resolveBase(repo.root, undefined)).read())
  const channel = new Channel()
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))
  const recent = (): string => [...store.view()[0]!.lines.values()].map((l) => (l.recent ? 'R' : '-')).join('')
  try {
    channel.publish(store.control())
    const child = spawn(python!, ['a.py'], { cwd: repo.root, env: agentEnv(channel) })
    const ended = new Promise((done) => child.on('exit', done))
    const until = async (done: () => boolean) => { for (let i = 0; i < 150 && !done(); i++) { await wait(100); for (const m of channel.drain()) store.add(m) } }
    await until(() => store.view()[0]!.lines.get(8)?.state === 'ran')
    store.mark()
    channel.publish(store.control())
    await until(() => recent() === '--R--RRR')
    fs.writeFileSync(path.join(repo.root, 'stop'), '')
    await ended
    assert.equal(recent(), '--R--RRR')
  } finally { channel.dispose() }
})

// ---- speed
check('a hot loop in a changed file stays usable', PY, (repo) => {
  repo.write({ 'a.py': 'import time\ndef loop(n):\n    x = 0\n    for i in range(n):\n        x += i\n    return x\ndef small(i):\n    i += 1\n    return i\nt = time.process_time()\nloop(1000000)\na = time.process_time()\nfor i in range(400000): small(i)\nprint(a - t, time.process_time() - a)\n' })
  const best = (runs: string[]) => runs.map((s) => s.trim().split(/\s+/).slice(-2).map(Number)).reduce((x, y) => x.map((v, i) => Math.min(v, y[i]!)))
  const plain = best([1, 2].map(() => bare(repo.root, [python!, 'a.py']).stdout))
  const ours = best([1, 2].map(() => /[\d.e-]+ [\d.e-]+(?=\s)/.exec(ranyet(repo.root, [python!, 'a.py']).run.stdout)![0]))
  // Both were 50 times and more: every line asked too much, and calls never counted as completely seen.
  const slower = ours.map((v, i) => v / Math.max(plain[i]!, 0.016))
  assert.ok(slower.every((n) => n < 30), `loop and calls became ${slower.join(' and ')} times slower: ${plain} s became ${ours} s`)
})

// ---- processes that ranyet cannot see into
const HEAD = 'import os, subprocess, sys\nclean = {k: v for k, v in os.environ.items() if k not in ("PYTHONPATH", "NODE_OPTIONS")}\n'
const node = JSON.stringify(process.execPath)
const CHILDREN: [string, string, 'N' | 'R' | 'U', 'N' | 'R' | 'U'][] = [
  ['the same environment', 'subprocess.run([sys.executable, "kid.py"], check=True)', 'R', 'N'],
  ['a copy of the environment', 'subprocess.run([sys.executable, "-B", "kid.py"], check=True, env=dict(os.environ, X="1"))', 'R', 'N'],
  ['a program next to it that uses the environment', 'subprocess.run("echo hi", shell=True, check=True)', 'N', 'N'],
  ['Python without it', 'subprocess.run([sys.executable, "kid.py"], check=True, env=clean)', 'U', 'N'],
  ['Python -I', 'subprocess.run([sys.executable, "-I", "kid.py"], check=True)', 'U', 'N'],
  ['Python -E', 'subprocess.run([sys.executable, "-B", "-uE", "kid.py"], check=True)', 'U', 'N'],
  ['Python -S', 'subprocess.run([sys.executable, "-W", "ignore", "-S", "kid.py"], check=True)', 'U', 'N'],
  ['options of the script itself', 'subprocess.run([sys.executable, "kid.py", "-I", "-E", "-S"], check=True)', 'R', 'N'],
  ['a shell without it', `subprocess.run('"%s" kid.py' % sys.executable, shell=True, check=True, env=clean)`, 'U', 'U'],
  ['a shell with -I', `subprocess.run('"%s" -I kid.py' % sys.executable, shell=True, check=True)`, 'U', 'N'],
  ['a shell that changes it', `subprocess.run(("set PYTHONPATH=x&& " if os.name == "nt" else "PYTHONPATH=x ") + '"%s" kid.py' % sys.executable, shell=True, check=True)`, 'U', 'N'],
  ['os.system with -I', `os.system(("" if os.name != "nt" else "call ") + '"%s" -I kid.py' % sys.executable)`, 'U', 'N'],
  ['os.environ without it', 'del os.environ["PYTHONPATH"]\nsubprocess.run([sys.executable, "kid.py"], check=True)', 'U', 'N'],
  ['os.spawnve', 'os.spawnve(os.P_WAIT, sys.executable, [sys.executable, "kid.py"], clean)', 'U', 'N'],
  ['os.execve', 'os.execve(sys.executable, [sys.executable, "kid.py"], clean)', 'U', 'N'],
  ['a mapping of another kind', 'import collections\nsubprocess.run([sys.executable, "kid.py"], check=True, env=collections.ChainMap(clean))', 'U', 'N'],
  ['Node without it', `subprocess.run([${node}, "kid.cjs"], check=True, env=clean)`, 'N', 'U'],
  ['Node with it', `subprocess.run([${node}, "kid.cjs"], check=True)`, 'N', 'R'],
]
for (const [name, line, py, js] of CHILDREN) {
  check(`child process: ${name}`, PY, (repo) => {
    // seen.cjs proves that ranyet can see into Node here, so that silence would count.
    repo.write({ 'main.py': `${HEAD}subprocess.run([${node}, "seen.cjs"], check=True)\nsys.stdout.flush()\n${line}\n`, 'kid.py': 'print("kid")\n', 'kid.cjs': 'console.log("kid")\n', 'seen.cjs': 'console.log("seen")\n' })
    const r = ranyet(repo.root, [python!, 'main.py'])
    // Windows Python often crashes in these two when they get an environment, with and without ranyet.
    if (!/^os.(exec|spawn)/.test(line)) assert.equal(r.run.status, 0, r.run.stderr)
    assert.equal(`${r.letters('kid.py')}${r.letters('kid.cjs')}`, `${py}${js}`)
    if (py !== 'R' && js !== 'R' && !/echo|os.(exec|spawn)/.test(line)) assert.match(r.run.stdout, /kid/)
  })
}

// ---- names of the user's own modules
check("the user's modules with names of the standard library", PY, async (repo) => {
  const loud = (name: string) => `print("loaded ${name}")\nmine = ${JSON.stringify(name)}\n`
  repo.write({ 'main.py': 'import token\nimport dis\nprint(token.mine, dis.mine)\n', 'token.py': loud('token'), 'shadow/dis.py': loud('dis'), 'shadow/tokenize.py': loud('tokenize') })
  const shadow = path.join(repo.root, 'shadow')
  const plain = spawnSync(python!, ['main.py'], { cwd: repo.root, encoding: 'utf8', env: { ...process.env, PYTHONPATH: shadow } })
  const r = ranyet(repo.root, [python!, 'main.py'], { env: { PYTHONPATH: shadow } })
  assert.match(plain.stdout, /token dis/)
  assert.ok(r.run.stdout.includes(plain.stdout) && !r.run.stdout.includes('loaded tokenize'), r.run.stdout + r.run.stderr)
  assert.equal(r.letters('main.py'), '..R')
  assert.equal(r.letters('token.py'), 'RR')
})
