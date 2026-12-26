/**
 * Accuracy check against an independent answer: npm run truth [library|all] [tool]
 *
 * Real libraries are copied into a repository. In one copy a counter is written before every statement and
 * into every side of every condition, and the program runs without ranyet. The other copy goes through a
 * build tool and runs under ranyet. Then every line with such a point must agree: "ran" needs every point
 * of the line reached, "never" needs none, "partial" needs some. "unsure" is counted separately.
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { parse } from '@babel/parser'
import { makeRepo, track } from '../../test/harness.ts'
import { LIBRARIES, type Library } from './libraries.ts'
import { TOOLS, TSX } from './tools.ts'

interface Point { readonly key: string; readonly line: number; readonly col: number }

/** Writes counters into the original text. Deliberately separate from the code that ranyet itself uses. */
function count(code: string, file: string): { text: string; points: Point[] } {
  const ast = parse(code, { sourceType: 'unambiguous', plugins: file.endsWith('.ts') ? ['typescript'] : ['jsx'], errorRecovery: true })
  const points: Point[] = []
  const inserts: { at: number; text: string; rank: number }[] = []
  const add = ({ line, column: col }: { line: number; column: number }) => {
    const key = `${file}#${points.length}`
    points.push({ key, line, col })
    return `globalThis.__T?.add(${JSON.stringify(key)})`
  }
  const named = (n: any) => /^(ArrowFunction|Function|Class)Expression$/.test(n.type) && !n.id
  const wrap = (n: any) => {
    const text = add(n.loc.start)
    inserts.push({ at: n.start, text: `(${text},`, rank: 1e8 - (n.end - n.start) }, { at: n.end, text: ')', rank: n.end - n.start - 1e8 })
  }
  const bare = (n: any) => { // the body of an if or loop without braces
    if (!n || quiet.test(n.type) || (n.type === 'VariableDeclaration' && !n.declarations.some((d: any) => d.init))) return
    inserts.push({ at: n.start, text: `{${add(n.loc.start)};`, rank: 0 }, { at: n.end, text: '}', rank: 1e7 - 1e8 })
  }
  const quiet = /^(Function|Class)Declaration$|^(Import|Export(All|Named|Default))Declaration$|^(Empty|Block|Labeled|Try)Statement$|^TS/
  const visit = (n: any): void => {
    if (!n || typeof n.type !== 'string') return
    if (n.type.startsWith('TS') && !/^TS(As|Satisfies|NonNull|TypeAssertion)/.test(n.type)) return
    const list = n.type === 'SwitchCase' ? n.consequent : ['Program', 'BlockStatement', 'StaticBlock'].includes(n.type) ? n.body : []
    for (const s of list) {
      if (quiet.test(s.type) || (s.type === 'VariableDeclaration' && (s.declare || !s.declarations.some((d: any) => d.init)))) continue
      inserts.push({ at: s.start, text: `${add(s.loc.start)};`, rank: 0 })
    }
    if (n.type === 'IfStatement') { bare(n.consequent); bare(n.alternate) }
    if (/^(For|ForIn|ForOf|While|DoWhile)Statement$/.test(n.type)) bare(n.body)
    if (n.type === 'ForStatement' && n.update) wrap(n.update)
    if (n.type === 'ConditionalExpression') { wrap(n.consequent); wrap(n.alternate) }
    if (n.type === 'LogicalExpression') wrap(n.right)
    if (n.type === 'ArrowFunctionExpression' && n.body.type !== 'BlockStatement') wrap(n.body)
    if (n.type === 'AssignmentPattern' && !named(n.right)) wrap(n.right)
    for (const key of Object.keys(n)) {
      if (['loc', 'tokens', 'comments', 'errors', 'extra', 'leadingComments', 'trailingComments', 'innerComments'].includes(key)) continue
      const value = n[key]
      if (Array.isArray(value)) value.forEach(visit)
      else if (value && typeof value === 'object') visit(value)
    }
  }
  visit(ast.program)
  inserts.sort((a, b) => a.at - b.at || a.rank - b.rank)
  let text = ''
  let done = 0
  for (const i of inserts) { text += code.slice(done, i.at) + i.text; done = i.at }
  return { text: text + code.slice(done), points }
}

function setup(lib: Library) {
  const repo = makeRepo({ 'package.json': lib.commonjs ? '{}' : '{"type":"module"}', '.gitignore': 'node_modules\ndist\n' })
  fs.symlinkSync(path.resolve('node_modules'), path.join(repo.root, 'node_modules'), 'junction')
  return repo
}

async function check(lib: Library, toolName: string, verbose: boolean): Promise<number> {
  const sources = Object.fromEntries(lib.files.map(([from, to]) => [to, fs.readFileSync(from, 'utf8').replace(/\r\n/g, '\n').replace(/\n\/\/# sourceMappingURL=.*\s*$/, '\n')]))
  const repo = setup(lib)
  repo.write({ [lib.main]: lib.driver, ...sources })
  const args = TOOLS[toolName]!(repo, lib)
  if (!args) { repo.dispose(); return 0 }

  const plans = Object.entries(sources).map(([file, code]) => ({ file, code, ...count(code, file) }))
  const counted = setup(lib)
  counted.write({
    [lib.main]: lib.driver, ...Object.fromEntries(plans.map((p) => [p.file, p.text])),
    'count.cjs': "globalThis.__T = new Set(); process.on('exit', () => require('fs').writeFileSync('truth.json', JSON.stringify([...globalThis.__T])))",
  })
  const plain = spawnSync(process.execPath, ['-r', './count.cjs', ...(lib.main.endsWith('.ts') ? ['--import', TSX] : []), lib.main], { cwd: counted.root, encoding: 'utf8' })
  if (plain.status !== 0) throw new Error(`${lib.name}: counted run failed\n${plain.stderr.slice(0, 1500)}`)
  const reached = new Set(JSON.parse(fs.readFileSync(path.join(counted.root, 'truth.json'), 'utf8')) as string[])
  counted.dispose()

  const { store, run } = await track(repo, process.execPath, args, { NODE_ENV: 'development' })
  if (run.status !== 0) throw new Error(`${lib.name} / ${toolName}: failed under ranyet ${run.error ?? ''}\n${run.stderr.slice(0, 1500)}\n${run.stdout.slice(-800)}`)
  const views = store.view()
  repo.dispose()

  let same = 0
  let unsure = 0
  const wrong: string[] = []
  const examples: string[] = []
  for (const { file, code, points } of plans) {
    const rows = code.split('\n')
    const view = views.find((f) => f.path === file)
    if (!view) continue
    for (const [line, here] of Map.groupBy(points, (p) => p.line)) {
      const { state } = view.lines.get(line)!
      const hits = here.filter((p) => reached.has(p.key)).length
      const truth = hits === here.length ? 'ran' : hits ? 'partial' : 'never'
      // A line that continues a statement holds code without a counter, which may have run.
      const first = /^[\s})\];,]*(else\s+)?/.exec(rows[line - 1]!)![0].length
      const continues = !here.some((p) => p.col <= first)
      const label = `${file}:${line}  said ${state}, truth ${truth}  ${rows[line - 1]!.trim().slice(0, 110)}`
      if (state === 'unsure' || state === 'neutral') { unsure += 1; examples.push(`${label}  (${view.why ?? 'no reason'})`) }
      else if (state === truth || (continues && state === 'partial' && truth === 'never')) same += 1
      else wrong.push(label)
    }
  }
  console.log(`${`${lib.name} / ${toolName}`.padEnd(32)}${String(same).padStart(6)} agree${String(wrong.length).padStart(6)} wrong${String(unsure).padStart(6)} unsure`)
  for (const l of wrong.slice(0, 12)) console.log(`     WRONG   ${l}`)
  if (verbose) for (const l of examples.slice(0, 12)) console.log(`     UNSURE  ${l}`)
  return wrong.length
}

const [only = 'all', tool = 'all', verbose] = process.argv.slice(2)
if (only !== 'all' && tool !== 'all') {
  const failed = await check(LIBRARIES.find((l) => l.name === only)!, tool, verbose !== undefined).catch((e: Error) => { console.log(e.message); return 1 })
  process.exit(failed ? 1 : 0)
}

/** Every pair gets its own process, a few at a time. */
const pairs = LIBRARIES.filter((l) => only === 'all' || l.name === only).flatMap((l) => Object.keys(TOOLS).filter((t) => tool === 'all' || t === tool).map((t) => [l.name, t] as const))
let failed = 0
await Promise.all(Array.from({ length: 5 }, async () => {
  for (let pair = pairs.shift(); pair; pair = pairs.shift()) {
    const child = spawn(process.execPath, [...process.execArgv, 'scripts/truth/run.ts', ...pair], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out += d })
    const code = await new Promise((resolve) => child.on('close', resolve))
    process.stdout.write(out)
    if (code !== 0) failed += 1
  }
}))
console.log(failed ? `\n${failed} checks found wrong lines or could not run.` : '\nNo wrong line found.')
process.exit(failed ? 1 : 0)
