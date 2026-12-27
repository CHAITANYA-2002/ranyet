/** What people do every day: run again, ask for the state, check before a commit, start a file by its name. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { alignLines } from '../src/engine/lines.ts'
import { misplaced, parseArgs } from '../src/run/args.ts'
import { directCommand } from '../src/run/direct.ts'
import { fileFor, serve } from '../src/run/serve.ts'
import { distance, mistakeIn, nearest, suggestCommands, unknownProgram } from '../src/run/suggest.ts'
import { CLI, python, ranyet, testEnv } from './cli.ts'
import { makeRepo, type Repo } from './harness.ts'

const node = process.execPath
const cli = (cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) => spawnSync(node, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...testEnv, CI: '', GITHUB_ACTIONS: '', GITHUB_BASE_REF: '', ...env }, timeout: 60_000 })
const git = (repo: Repo, ...args: string[]) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args], { cwd: repo.root, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
const withRepo = (committed: Record<string, string>, body: (repo: Repo) => void | Promise<void>) => async () => { const repo = makeRepo(committed); try { await body(repo) } finally { repo.dispose() } }
const TWO_WAYS = "const n = Number(process.argv[2])\nif (n > 5) {\n  console.log('big')\n} else {\n  console.log('small')\n}\nconst word = n > 5 ? 'big' : 'small'\nfunction never() {\n  return word\n}\n"

test('a program that runs the text of a file itself', withRepo({}, (repo) => {
  repo.write({
    'index.html': '<!doctype html>\n<script>\n  function add(a, b) {\n    return a + b\n  }\n</script>\n', 'lib.js': 'function twice(n) {\n  return n * 2\n}\n', 'unused.js': 'function unused(n) {\n  return n * 3\n}\n',
    'a.cjs': "const fs = require('fs')\nconst own = /<script>([^]*)<\\/script>/.exec(fs.readFileSync('index.html', 'utf8'))[1]\n;(0, eval)(own)\nconsole.log(add(1, 2), new Function(fs.readFileSync('lib.js', 'utf8') + ';return twice(4)')())\n",
  })
  const { run, letters } = ranyet(repo.root, [node, 'a.cjs'])
  assert.equal(run.stdout.trim(), '3 8')
  assert.deepEqual([letters('index.html'), letters('lib.js'), letters('unused.js')], ['...U..', '.U.', '.N.'])
}))

test('results of earlier runs count until the code changes', withRepo({}, (repo) => {
  repo.write({ 'a.cjs': TWO_WAYS })
  assert.equal(ranyet(repo.root, [node, 'a.cjs', '9']).letters('a.cjs'), 'RRR.N.P.N.')
  const second = ranyet(repo.root, [node, 'a.cjs', '1'])
  assert.equal(second.letters('a.cjs'), 'RRR.R.R.N.')
  assert.equal(second.report.before, 2)
  assert.equal(second.report.runs, 1)
  assert.match(second.run.stderr, /2 other lines ran in an earlier run, but not in this one/)
  // The same line with another text did not run yet. What stands around it did.
  repo.write({ 'a.cjs': TWO_WAYS.replace("'big')", "'huge')") })
  assert.equal(ranyet(repo.root, [node, 'a.cjs', '1']).letters('a.cjs'), 'RRN.R.R.N.')
  // Lines above it move it, and it is still the same code.
  repo.write({ 'a.cjs': `// new\n\n${TWO_WAYS}` })
  assert.equal(ranyet(repo.root, [node, 'a.cjs', '1']).letters('a.cjs'), '..RRN.R.R.N.')
  assert.equal(ranyet(repo.root, [node, 'a.cjs', '1'], { args: ['--fresh'] }).letters('a.cjs'), '..RRN.R.P.N.')
  assert.equal(ranyet(repo.root, [node, 'a.cjs', '9']).letters('a.cjs'), '..RRR.R.R.N.')
}))

test('an answer that nobody has is not made up from an earlier run', withRepo({ 'package.json': '{}' }, (repo) => {
  // While a coverage tool measures, ranyet does not look.
  repo.write({ 'a.cjs': TWO_WAYS, 'b.cjs': 'console.log(1)\n' })
  const measured = { NODE_V8_COVERAGE: path.join(repo.root, 'node_modules/cov') }
  assert.equal(ranyet(repo.root, [node, 'a.cjs', '9'], { env: measured }).letters('a.cjs'), 'UUU.U.U.U.')
  const { stdout } = cli(repo.root, ['status', '--json', '-'])
  const status = JSON.parse(stdout) as { unsure: { file: string }[]; never: { file: string }[] }
  assert.ok(status.unsure.some((u) => u.file === 'a.cjs'), stdout)
  assert.ok(!status.never.some((u) => u.file === 'a.cjs'))
  // A run that did look knows better.
  ranyet(repo.root, [node, 'a.cjs', '9'])
  assert.deepEqual((JSON.parse(cli(repo.root, ['status', '--json', '-']).stdout) as typeof status).unsure.filter((u) => u.file === 'a.cjs'), [])
}))

test('ranyet status: runs nothing and says what is known', withRepo({}, (repo) => {
  repo.write({ 'a.cjs': TWO_WAYS })
  assert.match(cli(repo.root, ['status']).stderr, /no run is remembered for this folder yet/)
  assert.equal(cli(repo.root, ['status', '--check']).status, 3)
  ranyet(repo.root, [node, 'a.cjs', '9'])
  ranyet(repo.root, [node, 'a.cjs', '1'])
  const status = cli(repo.root, ['status'])
  assert.match(status.stderr, /from 2 runs, the last one just now/)
  assert.match(status.stderr, /1 of 6 changed lines never ran\./)
  assert.match(status.stderr, /a\.cjs:9\n\s+8 \| function never\(\) \{\n\s+> 9 \|   return word/)
  assert.equal(status.status, 0)
  assert.equal(cli(repo.root, ['--check', 'status']).status, 3)
  assert.match(cli(repo.root, ['status', 'x']).stderr, /takes no command/)
}))

test('--check: the exit code tells whether a changed line never ran', withRepo({}, (repo) => {
  repo.write({ 'a.cjs': TWO_WAYS, 'b.cjs': 'const b = 1\nconsole.log(b ? 1 : 2)\n', 'fail.cjs': 'process.exit(7)\n' })
  const failed = cli(repo.root, ['--fresh', '--check', '--no-browser', node, 'a.cjs', '9'])
  assert.equal(failed.status, 3)
  assert.match(failed.stderr, /check failed\. \d+ of \d+ changed lines never ran/)
  assert.equal(cli(repo.root, ['--fresh', '--check', '--no-browser', node, 'fail.cjs']).status, 7)
  repo.commit()
  repo.write({ 'b.cjs': 'const b = 2\nconsole.log(b ? 1 : 3)\n' })
  assert.equal(cli(repo.root, ['--fresh', '--check', '--no-browser', node, 'b.cjs']).status, 0)
  assert.equal(cli(repo.root, ['--fresh', '--strict', '--no-browser', node, 'b.cjs']).status, 3)
}))

test('--staged: only what the next commit takes', withRepo({ 'a.cjs': 'console.log(1)\n', 'b.cjs': 'console.log(1)\n' }, (repo) => {
  repo.write({ 'a.cjs': 'console.log(2)\nif (0) console.log(3)\n' })
  git(repo, 'add', 'a.cjs')
  repo.write({ 'a.cjs': 'console.log(2)\nif (0) console.log(3)\nif (0)\n  console.log(4)\n', 'b.cjs': 'if (0)\n  console.log(5)\n', 'new.cjs': 'if (0)\n  console.log(6)\n' })
  const { report, letters } = ranyet(repo.root, [node, 'a.cjs'], { args: ['--staged'] })
  assert.deepEqual(report.files.map((f) => f.path), ['a.cjs'])
  assert.equal(letters('a.cjs'), 'RP')
  // What git takes counts, also when the file on the disk is another one by now.
  repo.write({ 'a.cjs': 'console.log(1)\n' })
  const other = ranyet(repo.root, [node, 'a.cjs'], { args: ['--staged', '--fresh'] })
  assert.equal(other.letters('a.cjs'), 'NN')
  repo.write({ 'a.cjs': 'console.log(2)\nif (0) console.log(3)\n' })
  assert.equal(ranyet(repo.root, [node, 'a.cjs'], { args: ['--staged'] }).letters('a.cjs'), 'RP')
  assert.equal(cli(repo.root, ['--check', '--staged', 'status']).status, 0)
  git(repo, 'reset', '-q')
  assert.match(cli(repo.root, ['--staged', 'status']).stderr, /nothing is staged/)
  assert.deepEqual([...alignLines('a\nb', 'x\na\nb')], [[1, 2], [2, 3]])
}))

test('one commit and nothing changed since: every line counts', withRepo({ 'a.cjs': TWO_WAYS }, (repo) => {
  const { run, letters } = ranyet(repo.root, [node, 'a.cjs', '9'])
  assert.match(run.stderr, /only one commit and nothing changed since, so every line counts/)
  assert.equal(letters('a.cjs'), 'RRR.N.P.N.')
  repo.write({ 'b.cjs': 'console.log(1)\n' })
  assert.deepEqual(ranyet(repo.root, [node, 'b.cjs']).report.files.map((f) => f.path), ['b.cjs'])
}))

test('changes inside a submodule are named, not called code that cannot run', withRepo({}, (repo) => {
  const inner = makeRepo({ 'x.cjs': 'console.log(1)\n' })
  try {
    fs.cpSync(inner.root, path.join(repo.root, 'lib'), { recursive: true })
    git(repo, 'add', 'lib')
    repo.commit()
    repo.write({ 'lib/x.cjs': 'console.log(2)\n' })
    const { stderr } = cli(repo.root, ['--no-browser', node, 'lib/x.cjs'])
    assert.match(stderr, /there is no answer for these changes\.[^]*lib {2}It is a git submodule\. Start ranyet inside of it/)
  } finally { inner.dispose() }
}))

test('--strict: files that nobody looked at do not pass', withRepo({ 'ok.cjs': 'console.log(1)\n' }, (repo) => {
  repo.write({ 'ok.cjs': 'console.log(2)\n', 'half.cjs': 'const a = (\n' })
  const check = (option: string, ...rest: string[]) => cli(repo.root, [option, '--no-browser', ...rest])
  const strict = check('--strict', node, 'ok.cjs')
  assert.equal(strict.status, 3)
  assert.match(strict.stderr, /Could not be read[^]*half\.cjs[^]*check failed\./)
  assert.equal(check('--check', node, 'ok.cjs').status, 0)
  // The same answer without a run, also when nothing else has changed.
  assert.equal(cli(repo.root, ['--strict', 'status']).status, 3)
  repo.write({ 'ok.cjs': 'console.log(1)\n' })
  assert.equal(cli(repo.root, ['--strict', 'status']).status, 3)
  assert.equal(check('--strict', node, 'ok.cjs').status, 3)
  // Other languages were never promised.
  fs.rmSync(path.join(repo.root, 'half.cjs'))
  repo.write({ 'x.java': 'class X {}\n', 'ok.cjs': 'console.log(2)\n' })
  assert.equal(check('--strict', node, 'ok.cjs').status, 0)
}))

test('a Python file on a computer without Python is not called a syntax error', withRepo({}, (repo) => {
  repo.write({ 'a.cjs': 'console.log(1)\n', 'tool.py': 'print(1)\n' })
  // Only Node and git can be found.
  const git = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' }).stdout.split(/\r?\n/)[0]!
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-bin-'))
  if (process.platform !== 'win32') fs.symlinkSync(git, path.join(bin, 'git'))
  const { PATH: _, Path: __, ...rest } = testEnv as NodeJS.ProcessEnv
  try {
    const run = spawnSync(node, [CLI, '--no-browser', node, 'a.cjs'], { cwd: repo.root, encoding: 'utf8', env: { ...rest, PATH: process.platform === 'win32' ? path.dirname(git) : bin }, timeout: 60_000 })
    assert.match(run.stderr, /Could not be read\n {2}tool\.py {2}Reading it takes Python 3\.8 or newer, and none was found\./)
    assert.doesNotMatch(run.stderr, /syntax error/)
  } finally { fs.rmSync(bin, { recursive: true, force: true }) }
}))

test('a home folder that is broken or closed does not stop anything', withRepo({}, (repo) => {
  repo.write({ 'a.cjs': TWO_WAYS })
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-home-'))
  const env = { HOME: home, USERPROFILE: home }
  const run = (n: string) => cli(repo.root, ['--no-browser', '--json', '-', node, 'a.cjs', n], env)
  const never = (n: string) => { const { stdout, stderr, status } = run(n); assert.equal(status, 0, stderr); return (JSON.parse(stdout) as { never: { start: number }[] }).never.map((b) => b.start) }
  try {
    assert.deepEqual(never('9'), [5, 9])
    const [file] = fs.readdirSync(path.join(home, '.ranyet/memory'))
    for (const broken of ['', '{"version":1,', '[]', '{"version":1,"runs":2,"files":{}}', '{"version":1,"runs":1,"last":{"command":"x","time":"2026-01-01"},"files":{"a.cjs":{"text":7}}}', '{"version":99}']) {
      fs.writeFileSync(path.join(home, '.ranyet/memory', file!), broken)
      assert.deepEqual(never('1'), [3, 9], broken)
    }
    assert.deepEqual(never('9'), [9], 'it is written again')
    // Results of a folder that nobody used for a month go away. Everything else in there stays.
    const old = (name: string, days: number) => { const f = path.join(home, '.ranyet/memory', name); fs.writeFileSync(f, '{}'); fs.utimesSync(f, new Date(), new Date(Date.now() - days * 86_400_000)) }
    for (const [name, days] of [['gone.json', 31], ['draft.json.77.tmp', 31], ['new.json', 29], ['notes.txt', 400]] as const) old(name, days)
    run('9')
    assert.deepEqual(fs.readdirSync(path.join(home, '.ranyet/memory')).sort(), [file, 'new.json', 'notes.txt'].sort())
    // A file where the folder should be: nothing can be kept, and the answer still comes.
    fs.rmSync(path.join(home, '.ranyet'), { recursive: true, force: true })
    fs.writeFileSync(path.join(home, '.ranyet'), 'x')
    assert.deepEqual(never('1'), [3, 9])
    assert.match(run('1').stderr, /the report could not be saved/)
  } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
}))

test('two runs at the same time: both results are kept', withRepo({}, async (repo) => {
  repo.write({ 'a.cjs': `${TWO_WAYS}setTimeout(() => {}, 1500)\n` })
  const start = (n: string) => new Promise<void>((resolve, reject) => { spawn(node, [CLI, '--no-browser', node, 'a.cjs', n], { cwd: repo.root, env: testEnv, stdio: 'ignore' }).on('error', reject).on('exit', (code) => (code ? reject(new Error(`exit ${code}`)) : resolve())) })
  await Promise.all([start('9'), start('1')])
  const run = cli(repo.root, ['status', '--json', '-'])
  const status = JSON.parse(run.stdout) as { never: { start: number }[]; partial: object[] }
  assert.deepEqual([status.never.map((b) => b.start), status.partial], [[9], []])
  assert.match(run.stderr, /from 2 runs/)
}))

test('a file in place of a command', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-direct-'))
  try {
    fs.writeFileSync(path.join(folder, 'a b.py'), 'print(1)\n')
    fs.writeFileSync(path.join(folder, 'x.mjs'), 'console.log(process.argv[2])\n')
    fs.writeFileSync(path.join(folder, 't.ts'), 'const a: number = 1\nconsole.log(a)\n')
    fs.writeFileSync(path.join(folder, 'i.html'), '<p>x</p>')
    assert.match(directCommand(['a b.py', '1'], folder)!.means, /^python3? a b\.py 1$|^py a b\.py 1$/)
    assert.deepEqual(directCommand(['x.mjs', '1'], folder)!.command, ['node', 'x.mjs', '1'])
    assert.equal(directCommand(['node', 'x.mjs'], folder), null)
    assert.equal(directCommand(['missing.py'], folder), null)
    // What Node reads by itself depends on its version.
    for (const f of ['t.ts', 'u.tsx']) fs.writeFileSync(path.join(folder, f), 'const a: number = 1\nconsole.log(a)\n')
    const how = (file: string, version: string) => directCommand([file], folder, version)!.command.slice(0, -1).join(' ')
    assert.deepEqual(['20.19.0', '22.5.1', '22.6.0', '23.5.0', '23.6.0', '26.0.0'].map((v) => how('t.ts', v)), ['npx tsx', 'npx tsx', 'node --experimental-strip-types', 'node --experimental-strip-types', 'node', 'node'])
    assert.equal(how('u.tsx', '26.0.0'), 'npx tsx')
    fs.mkdirSync(path.join(folder, 'sub'))
    fs.writeFileSync(path.join(folder, 'sub/j k.html'), '<p>x</p>')
    assert.deepEqual([directCommand(['i.html'], folder)!.page, directCommand(['sub/j k.html'], folder)!.page, directCommand(['../i.html'], path.join(folder, 'sub'))!.page], ['/i.html', '/sub/j%20k.html', '/i.html'])
    const run = cli(folder, ['x.mjs', 'hello'])
    assert.equal(run.stdout.trim(), 'hello', run.stderr)
    assert.match(run.stderr, /starting node x\.mjs hello[^]*The line ran\./)
    if (Number(process.versions.node.split('.')[0]) >= 22) assert.equal(cli(folder, ['t.ts']).stdout.trim(), '1')
  } finally { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }) }
})

test('ideas for a folder', () => {
  const ideas = (files: Record<string, string>) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-ideas-'))
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, name), text)
    try { return suggestCommands(folder) } finally { fs.rmSync(folder, { recursive: true, force: true }) }
  }
  assert.deepEqual(ideas({}), [])
  assert.deepEqual(ideas({ 'index.html': '<script src="./script.js"></script>', 'script.js': '', 'style.css': '' }), ['index.html'])
  assert.deepEqual(ideas({ 'package.json': '{"main":"index.js","scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}', 'index.js': '' }), ['index.js'])
  assert.deepEqual(ideas({ 'package.json': '{"scripts":{"dev":"vite","test":"vitest"}}', 'pnpm-lock.yaml': '', 'index.html': '' }), ['pnpm dev'])
  assert.deepEqual(ideas({ 'q1.py': '', 'q2.py': '', 'q 3.py': '', 'q4.py': '', 'test_q1.py': '' }), ['"q 3.py"', 'q1.py', 'q2.py'])
  assert.deepEqual(ideas({ 'manage.py': '' }), ['python manage.py runserver'])
})

test('small mistakes are named', withRepo({ 'package.json': '{"scripts":{"dev":"node a.cjs"}}' }, (repo) => {
  repo.write({ 'assignment.py': 'print(1)\n', 'a.cjs': '1\n' })
  assert.deepEqual([distance('dve', 'dev'), distance('', 'ab'), distance('kitten', 'sitting')], [1, 2, 3])
  assert.equal(nearest('zzz', ['dev']), null)
  assert.match(mistakeIn(['python', 'asignment.py'], repo.root)!, /no file called asignment\.py here\. Did you mean assignment\.py\?/)
  assert.match(mistakeIn(['npm', 'run', 'dve'], repo.root)!, /no script called "dve"\. Did you mean dev\?/)
  assert.equal(mistakeIn(['npm', 'run', 'dev'], repo.root), null)
  assert.equal(mistakeIn(['npm', 'install'], repo.root), null)
  assert.equal(mistakeIn(['python', '-m', 'pytest', 'x.py'], repo.root), null)
  assert.match(unknownProgram('pyhton'), /Did you mean python\?/)
  if (python) {
    const { stderr, status } = cli(repo.root, [python, 'asignment.py'])
    assert.equal(status, 2)
    assert.match(stderr, /ended with exit code 2 before any of your changed code ran\. There is no file called asignment\.py here/)
    assert.doesNotMatch(stderr, /Report:|annot tell/)
  }
  assert.equal(misplaced(['npm', 'run', 'dev', '--base', 'main']), '--base')
  assert.equal(misplaced(['npm', 'run', 'dev']), null)
}))

test('options', () => {
  assert.deepEqual(parseArgs(['--check', 'npm', 'test', '--strict']), { ...parseArgs([]), check: 'never', command: ['npm', 'test', '--strict'] })
  assert.equal(parseArgs(['--check', '--strict', 'x']).check, 'strict')
  assert.deepEqual([parseArgs(['status', '--json', '-']).status, parseArgs(['--', 'status']).status], [true, false])
  assert.throws(() => parseArgs(['--url', 'file:///x', 'y']), /ranyet index\.html/)
  assert.throws(() => parseArgs(['--what', 'y']), /does not know the option --what/)
})

test('results for other programs', withRepo({}, (repo) => {
  repo.write({ 'src/a.cjs': TWO_WAYS, 'x.java': 'class X {}\n' })
  const out = (name: string) => fs.readFileSync(path.join(repo.root, name), 'utf8')
  const summary = path.join(repo.root, 'summary.md')
  const run = cli(repo.root, ['--no-browser', '--json', '-', '--md', 'out.md', '--lcov', 'lcov.info', node, 'src/a.cjs', '9'], { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary })
  // Standard output holds the result alone, so the program writes to the other one.
  const json = JSON.parse(run.stdout) as { summary: string; never: object[]; partial: object[]; notFollowed: object[]; files: unknown[] }
  assert.match(run.stderr, /^big$/m)
  assert.equal(json.summary, '2 of 6 changed lines never ran, 1 ran only in part.')
  assert.deepEqual(json.never, [
    { file: 'src/a.cjs', start: 5, end: 5, text: ["  console.log('small')"], inside: { line: 4, text: '} else {' } },
    { file: 'src/a.cjs', start: 9, end: 9, text: ['  return word'], inside: { line: 8, text: 'function never() {' } },
  ])
  assert.deepEqual(json.partial, [{ file: 'src/a.cjs', line: 7, text: "const word = n > 5 ? 'big' : 'small'", never: ["'small'"] }])
  assert.deepEqual(json.notFollowed, [{ path: 'x.java', why: null }])
  assert.match(run.stderr, /::warning file=src\/a\.cjs,line=5,endLine=5,title=Never ran::This line never ran\./)
  assert.match(run.stderr, /::notice file=src\/a\.cjs,line=7,title=Ran only in part::Never ran: 'small'/)
  assert.match(out('out.md'), /\*\*2 of 6 changed lines never ran, 1 ran only in part\.\*\*[^]*`src\/a\.cjs:5`\n\n```js\nconsole\.log\('small'\)\n```[^]*- `src\/a\.cjs:7` this part never ran: ``'small'``/)
  assert.equal(fs.readFileSync(summary, 'utf8'), `### ranyet\n\n${out('out.md')}\n`)
  assert.deepEqual(out('lcov.info').split('\n').filter((l) => /^(SF|DA|LF|LH|BRDA)/.test(l)), ['SF:src/a.cjs', 'BRDA:7,0,0,1', 'BRDA:7,0,1,0', 'DA:1,1', 'DA:2,1', 'DA:3,1', 'DA:5,0', 'DA:7,1', 'DA:9,0', 'LF:6', 'LH:4'])
}))

test('a pull request is compared with its target', withRepo({ 'a.cjs': 'console.log(1)\n' }, (repo) => {
  git(repo, 'branch', '-M', 'main')
  git(repo, 'checkout', '-qb', 'topic')
  repo.write({ 'b.cjs': 'if (0)\n  console.log(2)\n' })
  repo.commit()
  git(repo, 'checkout', '-q', 'main')
  repo.write({ 'c.cjs': 'console.log(3)\n' })
  repo.commit()
  // What GitHub checks out: the merge of both, without a branch.
  git(repo, 'checkout', '-q', '--detach')
  git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'topic')
  git(repo, 'branch', '-D', 'main')
  const run = cli(repo.root, ['--check', '--no-browser', node, 'b.cjs'], { GITHUB_BASE_REF: 'main', CI: '1' })
  assert.match(run.stderr, /1 of 2 changed lines never ran/)
  assert.doesNotMatch(run.stderr, /c\.cjs/)
  assert.equal(run.status, 3)
  // Without a run it speaks about the same lines.
  const status = cli(repo.root, ['--json', '-', 'status'], { GITHUB_BASE_REF: 'main', CI: '1' })
  assert.deepEqual((JSON.parse(status.stdout) as { files: { path: string }[] }).files.map((f) => f.path), ['b.cjs'])
  // A copy with the newest commit alone cannot answer, and a check must not pass then.
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-shallow-'))
  try {
    assert.equal(spawnSync('git', ['clone', '-q', '--depth', '1', `file://${repo.root.replace(/\\/g, '/').replace(/^(?=\w:)/, '/')}`, copy]).status, 0)
    const lost = cli(copy, ['--check', '--no-browser', node, 'b.cjs'], { GITHUB_BASE_REF: 'main', CI: '1' })
    assert.match(lost.stderr, /does not hold main[^]*fetch-depth: 0/)
    assert.equal(lost.status, 1)
    assert.match(cli(copy, ['--base', 'main', node, 'b.cjs']).stderr, /git fetch --depth 1 origin main:refs\/remotes\/origin\/main/)
  } finally { fs.rmSync(copy, { recursive: true, force: true, maxRetries: 5 }) }
}))

test('the JSON file grows while a server runs, and `ranyet status` knows it too', withRepo({}, async (repo) => {
  repo.write({ 'server.cjs': "const http = require('http')\nhttp.createServer((q, r) => {\n  if (q.url === '/late')\n    r.write('late')\n  r.end('ok')\n}).listen(5654, () => console.log('up'))\n" })
  const file = path.join(repo.root, 'live.json')
  const run = spawn(node, [CLI, '--no-browser', '--json', file, node, 'server.cjs'], { cwd: repo.root, env: testEnv, stdio: ['ignore', 'pipe', 'ignore'] })
  const never = () => (JSON.parse(fs.readFileSync(file, 'utf8')) as { never: { start: number }[] }).never.map((n) => n.start)
  const until = async (what: string, check: () => unknown) => { for (let i = 0; i < 120; i++) { try { if (check()) return } catch { /* not yet */ } await new Promise((r) => setTimeout(r, 100)) } assert.fail(what) }
  try {
    await new Promise((r) => run.stdout.once('data', r))
    await fetch('http://localhost:5654/')
    await until('first result', () => String(never()) === '4')
    await fetch('http://localhost:5654/late')
    await until('second result', () => never().length === 0)
    await until('status', () => /All 6 changed lines ran/.test(cli(repo.root, ['status']).stderr))
  } finally { run.kill('SIGTERM'); await new Promise((r) => run.once('exit', r)) }
}))

test('the small server gives out the pages of its folder and nothing else', async () => {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ld-serve-')))
  try {
    fs.mkdirSync(path.join(folder, 'site/sub'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'secret.txt'), 'no')
    fs.mkdirSync(path.join(folder, 'site/.git'))
    fs.writeFileSync(path.join(folder, 'site/.git/config'), 'no')
    for (const [name, text] of Object.entries({ 'page one.html': '<p>one</p>', 'script.js': '1', '.env': 'KEY=1', 'sub/index.html': 'sub', 'about.html': 'about' })) fs.writeFileSync(path.join(folder, 'site', name), text)
    const root = path.join(folder, 'site')
    const name = (address: string) => { const f = fileFor(root, address); return f && path.relative(root, f).replace(/\\/g, '/') }
    assert.deepEqual(['/script.js?x=1', '/page%20one.html', '/sub/', '/about', '/.env', '/../secret.txt', '/%2e%2e/secret.txt', '/..%5Csecret.txt', '/sub', '/c:/x', '/%00', '/%'].map(name), ['script.js', 'page one.html', 'sub/index.html', 'about.html', null, null, null, null, null, null, null, null])
    assert.deepEqual(['ENV~1', 'GIT~1/config'].map((f) => fileFor(root, `/${f}`)), [null, null])
    const { url, close } = await serve(path.join(root, 'page one.html'))
    assert.equal((await fetch(new URL('/sub', url))).url, new URL('/sub/', url).href)
    const front = await fetch(new URL('/', url))
    assert.deepEqual([front.status, await front.text(), front.headers.get('content-type')], [200, '<p>one</p>', 'text/html; charset=utf-8'])
    assert.equal((await fetch(new URL('/script.js', url), { headers: { range: 'bytes=0-0' } })).status, 206)
    assert.equal((await fetch(new URL('/none', url))).status, 404)
    assert.equal((await fetch(new URL('/', url), { method: 'POST' })).status, 405)
    close()
  } finally { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }) }
})
