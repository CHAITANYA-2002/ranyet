/** The first minutes with ranyet: no repository, nothing changed, a typing mistake, no command at all. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CLI, ranyet, python, testEnv } from './cli.ts'
import { makeRepo } from './harness.ts'

const cli = (cwd: string, args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: testEnv, timeout: 60_000 })

test('a folder without git: every line counts as new, and nothing is written there', { skip: !python }, () => {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ld-plain-')))
  try {
    fs.mkdirSync(path.join(folder, 'node_modules/x'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'node_modules/x/a.js'), '1\n')
    fs.writeFileSync(path.join(folder, 'my work.py'), 'def grade(m):\n    if m > 90:\n        return "A"\n    return "B"\nprint(grade(95))\n')
    const before = fs.readdirSync(folder)
    const { run, letters, report } = ranyet(folder, [python!, 'my work.py'])
    assert.equal(run.stdout.trim(), 'A', run.stderr)
    assert.match(run.stderr, /no git repository, so every line counts as new/)
    assert.equal(letters('my work.py'), '.RRNR')
    assert.deepEqual(report.files.map((f) => f.path), ['my work.py'])
    assert.deepEqual(fs.readdirSync(folder).filter((f) => f !== '__pycache__'), before)
    // The program itself must not notice the stand-in.
    assert.equal(ranyet(folder, [process.execPath, '-p', 'String(process.env.GIT_DIR)']).run.stdout.trim(), 'undefined')
  } finally { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }) }
})

test('a whole disk or home folder is not taken for a project', () => {
  const run = cli(path.parse(process.cwd()).root, ['node', '-v'])
  assert.equal(run.status, 1)
  assert.match(run.stderr, /Go to the folder of your project/)
})

test('nothing uncommitted: the message names something to compare with', () => {
  const repo = makeRepo({ 'a.js': 'console.log(1)\n' })
  try {
    assert.doesNotMatch(cli(repo.root, ['--no-browser', 'node', 'a.js']).stderr, /--base/)
    repo.write({ 'a.js': 'console.log(2)\n' })
    repo.commit()
    assert.match(cli(repo.root, ['--no-browser', 'node', 'a.js']).stderr, /add --base HEAD~1/)
    const branch = spawnSync('git', ['checkout', '-qb', 'feature'], { cwd: repo.root })
    assert.equal(branch.status, 0)
    assert.match(cli(repo.root, ['--no-browser', 'node', 'a.js']).stderr, /add --base (main|master)/)
    assert.equal(ranyet(repo.root, ['node', 'a.js'], { args: ['--base', 'HEAD~1'] }).letters('a.js'), 'R')
  } finally { repo.dispose() }
})

test('a program that does not exist, and no command at all', () => {
  const repo = makeRepo({ 'package.json': '{"scripts":{"dev":"vite"}}', 'yarn.lock': '' })
  try {
    repo.write({ 'a.js': '1\n' })
    const typo = cli(repo.root, ['nodee', 'a.js'])
    assert.equal(typo.status, 127)
    assert.match(typo.stderr, /there is no program called "nodee"/)
    assert.doesNotMatch(typo.stderr, /annot tell/)
    assert.match(cli(repo.root, []).stdout, /try:\n\n {2}ranyet yarn dev\n/)
  } finally { repo.dispose() }
})
