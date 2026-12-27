/** ranyet may say "unsure", but never "ran" for code that did not run, and never "never" for code that did. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ranyet, python, type CliRun } from './cli.ts'
import { makeRepo, type Repo } from './harness.ts'

const node = process.execPath
const tsc = path.resolve('node_modules/typescript/bin/tsc')
const PY = { skip: !python }

const check = (name: string, options: { skip?: boolean }, body: (repo: Repo) => void) => test(name, options, () => {
  const repo = makeRepo({ 'package.json': '{}', '.gitignore': 'node_modules\ndist\n' })
  try { body(repo) } finally { repo.dispose() }
})
const status = (r: CliRun, file: string) => r.report.files.find((f) => f.path === file)?.status

// ---- code that ranyet cannot look into
check('a build without source maps', {}, (repo) => {
  repo.write({ 'src/index.ts': "const greet = (n: string): string => n.toUpperCase()\nconsole.log(greet('ran'))\n" })
  spawnSync(node, [tsc, 'src/index.ts', '--outDir', 'dist', '--types', ''], { cwd: repo.root })
  const r = ranyet(repo.root, [node, 'dist/index.js'])
  assert.match(r.run.stdout, /RAN/)
  assert.equal(r.letters('src/index.ts'), 'UU')
  assert.match(r.run.stderr, /source map/)
})

check('a build that is older than the source', {}, (repo) => {
  const pay = 'export function pay(n: number) {\n  return n * 2\n}\nconsole.log(pay(5))\n'
  repo.write({ 'src/index.ts': pay, 'tsconfig.json': '{"compilerOptions":{"sourceMap":true,"outDir":"dist","rootDir":"src","types":[],"module":"commonjs","target":"es2022","ignoreDeprecations":"6.0"},"include":["src"]}' })
  spawnSync(node, [tsc, '-p', '.'], { cwd: repo.root })
  const old = new Date(Date.now() - 60_000)
  for (const f of fs.readdirSync(path.join(repo.root, 'dist'))) fs.utimesSync(path.join(repo.root, 'dist', f), old, old)
  repo.write({ 'src/index.ts': `export function refund(amount: number) {\n  console.log('REFUND', amount)\n  if (amount > 1e9) {\n    process.exit(9)\n  }\n}\n${pay}` })
  const r = ranyet(repo.root, [node, 'dist/index.js'])
  assert.doesNotMatch(r.letters('src/index.ts'), /[RN]/)
  assert.match(r.run.stderr, /older/)
})

check('a child process with its own environment', {}, (repo) => {
  repo.write({ 'a.cjs': "require('child_process').spawnSync(process.execPath, ['b.cjs'], { env: { PATH: process.env.PATH }, stdio: 'inherit' })\n", 'b.cjs': "console.log('child ran')\n" })
  const r = ranyet(repo.root, [node, 'a.cjs'])
  assert.match(r.run.stdout, /child ran/)
  assert.equal(r.letters('a.cjs') + r.letters('b.cjs'), 'RU')
})

check('a command whose NODE_OPTIONS replace those of ranyet', {}, (repo) => {
  const set = process.platform === 'win32' ? 'set NODE_OPTIONS=--no-warnings&& node a.cjs' : 'NODE_OPTIONS=--no-warnings node a.cjs'
  repo.write({ 'package.json': JSON.stringify({ scripts: { dev: set } }), 'a.cjs': "console.log('hi')\n" })
  const r = ranyet(repo.root, ['npm', 'run', 'dev'])
  assert.match(r.run.stdout, /hi/)
  assert.equal(r.letters('a.cjs'), 'U')
})

check('python -I, which ignores the environment', PY, (repo) => {
  repo.write({ 'a.py': "print('hi')\n" })
  assert.equal(ranyet(repo.root, [python!, '-I', 'a.py']).letters('a.py'), 'U')
})

check('a file that really was not used is "never", even next to one that ran', {}, (repo) => {
  repo.write({ 'a.cjs': 'console.log(1)\n', 'unused.cjs': 'console.log(2)\n' })
  const r = ranyet(repo.root, [node, 'a.cjs'])
  assert.equal(r.letters('a.cjs') + r.letters('unused.cjs'), 'RN')
  assert.equal(status(r, 'unused.cjs'), 'not-loaded')
})

// ---- files that are easy to confuse
check('a changed twin of the file that ran', {}, (repo) => {
  const code = 'const at = Date.now()\nconst use = () => at\nconsole.log(typeof use())\n'
  repo.write({ 'packages/api/src/index.js': code, 'packages/web/src/index.js': 'old\n' })
  repo.commit()
  repo.write({ 'packages/web/src/index.js': `${code}console.log('web')\n` })
  const map = { version: 3, sources: ['webpack://api/./src/index.js'], sourcesContent: [code], names: [], mappings: 'AAAA;AACA;AACA' }
  repo.write({ 'packages/api/dist/main.js': `${code}//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}\n` })
  assert.doesNotMatch(ranyet(repo.root, [node, 'packages/api/dist/main.js']).letters('packages/web/src/index.js'), /[RP]/)
})

check('folders with spaces, accents and brackets', {}, (repo) => {
  const folders = ['my comps', 'café', '(grp)/[id]', '100%']
  repo.write({ 'main.cjs': folders.map((f) => `require(${JSON.stringify(`./${f}/x.cjs`)})\n`).join(''), ...Object.fromEntries(folders.map((f) => [`${f}/x.cjs`, 'globalThis.x = 1\n'])) })
  const r = ranyet(repo.root, [node, 'main.cjs'])
  for (const f of folders) assert.equal(r.letters(`${f}/x.cjs`), 'R', f)
})

check('a name written in another case', { skip: process.platform === 'linux' }, (repo) => {
  repo.write({ 'main.cjs': "require('./lib/Foo.cjs')\n", 'lib/foo.cjs': 'globalThis.x = 1\n' })
  assert.equal(ranyet(repo.root, [node, 'main.cjs']).letters('lib/foo.cjs'), 'R')
})

check('started in a subfolder, with renamed, staged and untouched files', {}, (repo) => {
  repo.write({ 'app/old.cjs': 'exports.a = 1\nexports.b = 2\nexports.c = 3\nexports.d = 4\n', 'app/same.cjs': 'exports.x = 1\n' })
  repo.commit()
  fs.renameSync(path.join(repo.root, 'app/old.cjs'), path.join(repo.root, 'app/new.cjs'))
  repo.write({ 'app/new.cjs': 'exports.a = 1\nexports.b = 2\nexports.c = 3\nexports.d = 4\nexports.e = 5\n', 'app/main.cjs': "require('./new.cjs')\nrequire('./same.cjs')\n" })
  spawnSync('git', ['add', '-A'], { cwd: repo.root })
  const r = ranyet(path.join(repo.root, 'app'), [node, 'main.cjs'])
  assert.equal(r.letters('app/main.cjs'), 'RR')
  assert.equal(r.letters('app/new.cjs'), 'R')
  assert.equal(r.report.files.length, 2)
})

// ---- Python
check('Python: bodies on the line of their header', PY, (repo) => {
  repo.write({ 'a.py': 'def f(): return 1\ndef g(): return 2\nz = lambda: 9\ny = lambda: 8\ndef h(x):\n    if x: return 2\n    return 3\nprint(g(), y(), h(0))\n' })
  // Before 3.11 Python reports lines only, so whether `return 2` ran cannot be known. The function bodies can.
  const tells = spawnSync(python!, ['-c', 'import sys; sys.exit(sys.version_info < (3, 11))']).status === 0
  assert.equal(ranyet(repo.root, [python!, 'a.py']).letters('a.py'), tells ? 'NRPR.PRR' : 'NRPR.URR')
})

check('Python: a module that is changed and loaded again', PY, (repo) => {
  const mod = 'def wipe():\n    return "deleted everything"\ndef hello():\n    return "welcome"\ndef go(admin):\n    if admin:\n        return wipe()\n    return hello()\n'
  repo.write({
    'mod.py': mod,
    'main.py': `import importlib, os, time\nimport mod\nmod.go(False)\ntext = open("mod.py").read()\ntime.sleep(0.05)\nopen("mod.py", "w", newline="").write("first = 1\\n" + text)\nos.utime("mod.py", (time.time() + 5, time.time() + 5))\nimportlib.reload(mod)\nmod.go(False)\nprint(mod.first)\n`,
  })
  const r = ranyet(repo.root, [python!, 'main.py'])
  assert.match(r.run.stdout, /1/)
  assert.equal(r.letters('mod.py'), 'R.N.R.RNR')
})

check('Python: awaited values are not errors', PY, (repo) => {
  repo.write({ 'a.py': 'import asyncio\nasync def w():\n    await asyncio.sleep(0)\n    return 1\nasync def main():\n    print(await asyncio.gather(w(), w()))\nasyncio.run(main())\n' })
  const r = ranyet(repo.root, [python!, 'a.py'])
  assert.equal(r.letters('a.py'), '..RR.RR')
  assert.deepEqual(r.report.files.flatMap((f) => f.hunks.flatMap((h) => h.rows.filter((x) => x.e))), [])
})

check('Python: threads, processes and a long statement that fails halfway', PY, (repo) => {
  repo.write({
    'a.py': 'import multiprocessing, threading\ndef work(n):\n    return n * 2\ndef low():\n    return 1\ndef bad():\n    return [\n        1,\n        int("x"),\n        low(),\n    ]\nif __name__ == "__main__":\n    t = threading.Thread(target=low)\n    t.start()\n    t.join()\n    with multiprocessing.Pool(1) as p:\n        print(p.map(work, [1]))\n    try:\n        bad()\n    except ValueError:\n        print("caught")\n',
  })
  const letters = ranyet(repo.root, [python!, 'a.py']).letters('a.py')
  assert.equal(letters[2], 'R')
  assert.equal(letters[4], 'R')
  assert.notEqual(letters[9], 'R')
  assert.equal(letters.slice(11), 'RRRRRR.R.R')
})

// ---- what leaves the program
check('the report holds no text of files it only lists, and no passwords from the command', {}, (repo) => {
  repo.write({ 'a.cjs': 'console.log(1)\n', 'secrets.env': 'API_KEY=supersecret123\n', 'deploy/account.json': '{"key":"PRIVATEKEYDATA"}\n', 'notes.txt': 'private note\n' })
  const r = ranyet(repo.root, [node, 'a.cjs', '--password=hunter2'])
  for (const secret of ['supersecret123', 'PRIVATEKEYDATA', 'private note']) {
    assert.ok(!r.html.includes(secret), secret)
    assert.ok(!JSON.stringify(r.report).includes(secret), secret)
  }
  assert.ok(!r.html.includes('hunter2'))
  assert.ok(r.html.includes('secrets.env'))
})

check('names and code cannot break out of the report page', {}, (repo) => {
  repo.write({ 'a.cjs': "console.log('</script><script>alert(1)</script>')\n" })
  const { html } = ranyet(repo.root, [node, 'a.cjs'])
  assert.ok(!html.includes('<script>alert(1)'))
})

test('helpful messages outside a repository and for unknown options', () => {
  const cli = (args: string[], cwd: string) => spawnSync(node, [path.resolve('dist/cli.js'), ...args], { cwd, encoding: 'utf8' })
  assert.match(cli(['node', '-v'], path.parse(process.cwd()).root).stderr, /not inside a git repository/)
  assert.match(cli(['--nope', 'node'], process.cwd()).stderr, /does not know the option --nope/)
})
