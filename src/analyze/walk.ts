import type { Pos, RegionKind } from '../types.ts'

export interface Node {
  type: string
  start: number
  end: number
  loc: { start: { line: number; column: number }; end: { line: number; column: number } }
  [key: string]: unknown
}

/** How a marker can be planted without changing what the code does. */
export type Planting =
  /** before a statement in a list of statements */
  | 'before'
  /** the statement is the unbraced body of an if or loop, so it needs a block */
  | 'block'
  /** around an expression: `(marker, expression)` */
  | 'wrap'
  | 'none'

export interface Site {
  readonly id: number
  readonly kind: RegionKind
  readonly type: string
  readonly start: Pos
  readonly end: Pos
  readonly from: number
  readonly to: number
  readonly parent: number | null
  readonly guard: string
  readonly planting: Planting
  readonly hoisted?: boolean
  readonly unused?: boolean
  /** Offsets of a value that can be kept while a marker behind it reports that it is complete. */
  readonly value?: readonly [number, number]
  next?: number
  head?: number
  /** Node reads the names that a CommonJS file exports from its text, and markers would hide them. */
  readonly isExport?: true
  /** Offset where the first nested region begins, so that everything before it belongs to this one alone. */
  inner: number
}

/** An expression inside a statement that may stand on a later line. */
export interface Step { readonly owner: number; readonly pos: Pos; readonly from: number; readonly to: number; readonly isExport?: true }

const SIMPLE = new Set(['ExpressionStatement', 'ThrowStatement', 'BreakStatement', 'ContinueStatement', 'DebuggerStatement', 'ReturnStatement', 'TSExportAssignment'])
const LOOPS = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement'])
const NEVER_EXECUTES = new Set([
  'ImportDeclaration', 'ExportAllDeclaration', 'EmptyStatement', 'Directive', 'InterpreterDirective', 'TSDeclareFunction', 'TSDeclareMethod', 'JSXEmptyExpression',
])
const TS_EXPRESSIONS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion', 'TSInstantiationExpression'])
const FIELDS = new Set(['ClassProperty', 'ClassPrivateProperty', 'ClassAccessorProperty'])
const OPTIONAL = new Set(['OptionalMemberExpression', 'OptionalCallExpression'])
const FUNCTIONS = new Set(['FunctionExpression', 'ObjectMethod', 'ClassMethod', 'ClassPrivateMethod'])
const SKIP_KEYS = new Set(['loc', 'start', 'end', 'range', 'extra', 'tokens', 'comments', 'leadingComments', 'trailingComments', 'innerComments', 'errors'])

const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && typeof (v as Node).type === 'string' && !!(v as Node).loc
const pos = (p: { line: number; column: number }): Pos => ({ line: p.line, col: p.column })
/** `const f = () => {}` names the function after `f`. Wrapping such a value would take the name away. */
const takesName = (n: Node) => /^(ArrowFunction|Function|Class)Expression$/.test(n.type) && !n.id
const child = (n: Node, key: string): Node | null => (isNode(n[key]) ? n[key] : null)

export function childrenOf(node: Node): Node[] {
  const found: Node[] = []
  let sorted = true
  const take = (value: unknown): void => {
    if (!isNode(value)) return
    if (found.length && found.at(-1)!.start > value.start) sorted = false
    found.push(value)
  }
  for (const key in node) {
    const value = node[key]
    if (typeof value !== 'object' || value === null || SKIP_KEYS.has(key)) continue
    if (Array.isArray(value)) value.forEach(take)
    else take(value)
  }
  return sorted ? found : found.sort((a, b) => a.start - b.start)
}

interface Context { readonly parent: number | null; readonly guard: string; /** Inside a statement that exports names, but not deeper than its functions. `define`: by Object.defineProperty. */ readonly isExport?: 'assign' | 'define' }

const isExports = (n: Node | null): boolean => !!n && ((n.type === 'Identifier' && n.name === 'exports')
  || (n.type === 'MemberExpression' && isNode(n.object) && ((n.object as Node).name === 'module' || isExports(n.object as Node))))
/** `module.exports = { ... }` and `Object.defineProperty(exports, 'x', { get: ... })`. */
const namesExports = (n: Node | null): Context['isExport'] =>
  (n?.type === 'AssignmentExpression' && isExports(n.left as Node) ? 'assign' : n?.type === 'CallExpression' && isExports((n.arguments as Node[])[0] ?? null) ? 'define' : undefined)
/** `return other.name` as the whole body, the only kind of getter that Node understands there. */
const isPlainGetter = (body: Node): boolean => {
  const [only, ...rest] = (body.body as Node[] | undefined) ?? []
  return !!only && !rest.length && only.type === 'ReturnStatement' && /^(Member|Identifier)/.test(child(only, 'argument')?.type ?? '')
}

/**
 * Splits a program into the regions that can run on their own. The original file and the code that
 * really runs go through the same walk, which is what makes their regions comparable.
 */
export function walk(program: Node, isUnused: (name: string) => boolean): { sites: Site[]; steps: Step[] } {
  const sites: Site[] = []
  const steps: Step[] = []

  const add = (n: { type?: string; start: number; end: number; loc: Node['loc'] }, kind: RegionKind, c: Context, more: Partial<Site> = {}): number => {
    const id = sites.length
    sites.push({
      id, kind, type: n.type ?? '', start: pos(n.loc.start), end: pos(n.loc.end), from: n.start, to: n.end, parent: c.parent, guard: c.guard,
      planting: 'none', inner: n.end, ...(c.isExport && kind === 'statement' && c.parent !== null ? { isExport: true } : {}), ...more,
    })
    for (let p = c.parent; p !== null; p = sites[p]!.parent) if (n.start > sites[p]!.from) sites[p]!.inner = Math.min(sites[p]!.inner, n.start)
    return id
  }
  const each = (nodes: readonly Node[], c: Context) => nodes.forEach((n) => visit(n, c))
  const step = (n: Node | null, c: Context) => {
    if (!n) return
    const target = n.type === 'SpreadElement' ? child(n, 'argument')! : n
    if (c.parent !== null) steps.push({ owner: c.parent, pos: pos(target.loc.start), from: target.start, to: target.end, ...(c.isExport ? { isExport: true } : {}) })
    visit(n, c)
  }
  const branch = (n: Node, role: string, c: Context, mark: string) =>
    visit(n, { parent: add({ ...n, type: role }, 'branch', c, { planting: 'wrap', value: [n.start, n.end] }), guard: c.guard + mark })

  /** A list of statements that run one after the other. */
  function list(nodes: readonly Node[], c: Context): void {
    let before: number | null = null
    for (const n of nodes) {
      const id = statement(n, c, 'before')
      if (id === null) continue
      if (before !== null) sites[before]!.next = id
      before = id
    }
  }
  /** The body of an if or loop, with or without braces. */
  function body(n: Node | null, c: Context): void {
    if (!n) return
    if (n.type === 'BlockStatement') visit(n, c)
    else statement(n, c, 'block')
  }
  /** Returns the id of the region when the statement does something. */
  function statement(n: Node, c: Context, planting: Planting): number | null {
    const { type } = n
    if (SIMPLE.has(type)) {
      const value = type === 'ReturnStatement' ? child(n, 'argument') : null
      const id = add(n, 'statement', c, { planting, ...(value ? { value: [value.start, value.end] as const } : {}) })
      each(childrenOf(n), { ...c, parent: id, isExport: type === 'ExpressionStatement' ? namesExports(child(n, 'expression')) : undefined })
      return id
    }
    if (type === 'VariableDeclaration') {
      const runs = !n.declare && (n.declarations as Node[]).some((d) => isNode(d.init))
      const id = add(n, runs ? 'statement' : 'none', c, { planting: runs ? planting : 'none' })
      if (!runs) return null
      for (const d of n.declarations as Node[]) { visit(d.id as Node, { ...c, parent: id }); if (isNode(d.init)) visit(d.init, { ...c, parent: id }) }
      return id
    }
    if (type === 'IfStatement') {
      const id = add(n, 'statement', c, { planting })
      const inside = { ...c, parent: id }
      visit(n.test as Node, inside)
      sites[id]!.head = (n.test as Node).loc.end.line
      body(n.consequent as Node, { parent: id, guard: `${c.guard}i` })
      body(child(n, 'alternate'), { parent: id, guard: `${c.guard}e` })
      return id
    }
    if (LOOPS.has(type)) {
      const id = add(n, 'statement', c, { planting })
      const inside = { ...c, parent: id }
      // `break` can leave a do-while loop before its test, which stands at the end.
      if (type === 'DoWhileStatement') {
        sites[id]!.head = n.loc.start.line
        body(child(n, 'body'), { parent: id, guard: `${c.guard}l` })
        branch(n.test as Node, 'test', inside, 'w')
        return id
      }
      const heads = ['init', 'left', 'right', 'test'].flatMap((k) => child(n, k) ?? [])
      for (const h of heads) {
        if (h.type !== 'VariableDeclaration') { visit(h, inside); continue }
        for (const d of h.declarations as Node[]) { visit(d.id as Node, inside); if (isNode(d.init)) visit(d.init, inside) }
      }
      const update = child(n, 'update')
      sites[id]!.head = Math.max(n.loc.start.line, ...[...heads, ...(update ? [update] : [])].map((h) => h.loc.end.line))
      if (update) branch(update, 'update', inside, 'u')
      body(child(n, 'body'), { parent: id, guard: `${c.guard}l` })
      return id
    }
    if (type === 'SwitchStatement') {
      const id = add(n, 'statement', c, { planting })
      visit(n.discriminant as Node, { ...c, parent: id })
      sites[id]!.head = (n.discriminant as Node).loc.end.line
      for (const item of n.cases as Node[]) list(item.consequent as Node[], { parent: add(item, 'none', { ...c, parent: id }, { head: child(item, 'test')?.loc.end.line ?? item.loc.start.line }), guard: `${c.guard}s` })
      return id
    }
    if (type === 'WithStatement') {
      // Any name inside is looked up in the object of the program first, so no marker may stand there.
      visit(n.object as Node, c)
      const first = sites.length
      const before = steps.length
      body(child(n, 'body'), c)
      for (let i = first; i < sites.length; i++) sites[i] = { ...sites[i]!, planting: 'none' }
      steps.length = before
      return null
    }
    if (type === 'LabeledStatement') {
      // The marker goes before the label, because `continue label` needs the loop right behind it.
      const inner = n.body as Node
      const id = statement(inner, c, planting)
      if (id !== null) sites[id] = { ...sites[id]!, from: n.start, to: n.end }
      return id
    }
    if (type === 'TryStatement') {
      const id = add(n, 'none', c)
      visit(n.block as Node, { parent: id, guard: `${c.guard}t` })
      const handler = child(n, 'handler')
      if (handler) visit(handler.body as Node, { parent: add(handler, 'none', { ...c, parent: id }), guard: `${c.guard}c` })
      const last = child(n, 'finalizer')
      if (last) visit(last, { parent: id, guard: `${c.guard}f` })
      return null
    }
    if (type === 'ExportNamedDeclaration') {
      const inner = child(n, 'declaration')
      if (!inner) { add(n, 'none', c); return null }
      exported.add(inner)
      const id = statement(inner, c, planting)
      if (id !== null) sites[id] = { ...sites[id]!, from: n.start, to: n.end }
      return id
    }
    if (type === 'ExportDefaultDeclaration') {
      const inner = n.declaration as Node
      if (/Declaration$/.test(inner.type) || inner.type === 'TSDeclareFunction') { exported.add(inner); visit(inner, { ...c, parent: add(n, 'none', c) }); return null }
      const id = add(n, 'statement', c, { planting })
      visit(inner, { ...c, parent: id })
      return id
    }
    visit(n, c)
    return null
  }

  const exported = new Set<Node>()
  const lookAhead = (n: Node, c: Context) => (n.type === 'BlockStatement' ? list(n.body as Node[], { ...c, parent: add(n, 'none', c) }) : null)

  /** Parameters and body of a function. Its conditions start from scratch. */
  function callable(n: Node, c: Context): void {
    const inside: Context = { parent: c.parent, guard: '', ...(c.isExport === 'define' && isPlainGetter(n.body as Node) ? { isExport: c.isExport } : {}) }
    each((n.params as Node[] | undefined) ?? [], inside)
    if (n.computed) visit(n.key as Node, c)
    lookAhead(n.body as Node, inside)
  }

  /** Everything after a `?.` runs only when the part before it is not null. */
  function optional(n: Node, c: Context): void {
    let first = n
    for (let at = n; ;) {
      if (at.optional) first = at
      const inside = (at.type.endsWith('CallExpression') ? at.callee : at.object) as Node
      if (!OPTIONAL.has(inside.type)) break
      at = inside
    }
    const before = (first.type.endsWith('CallExpression') ? first.callee : first.object) as Node
    const id = add({ type: 'optional', start: before.end, end: n.end, loc: { start: before.loc.end, end: n.loc.end } }, 'optional', c)
    const rest = (at: Node): void => childrenOf(at).forEach((x) => {
      if (x === before) visit(x, c)
      else if (OPTIONAL.has(x.type) && (at.callee === x || at.object === x)) rest(x)
      else visit(x, { parent: id, guard: `${c.guard}o` })
    })
    rest(n)
  }

  function visit(n: Node, c: Context): void {
    const { type } = n
    if (NEVER_EXECUTES.has(type)) { add(n, 'none', c); return }
    if (OPTIONAL.has(type)) { optional(n, c); return }
    if (SIMPLE.has(type) || LOOPS.has(type) || /^(If|Switch|With|Labeled|Try)Statement$|^VariableDeclaration$|^Export(Named|Default)Declaration$/.test(type)) { statement(n, c, 'none'); return }
    if (type.startsWith('TS') && !TS_EXPRESSIONS.has(type)) {
      if (type === 'TSEnumDeclaration') { add(n, n.declare || n.const ? 'none' : 'statement', c); return }
      const id = add(n, 'none', c)
      if (type === 'TSModuleDeclaration' && !n.declare) { const b = child(n, 'body'); if (b) visit(b, { ...c, parent: id }) }
      if (type === 'TSModuleBlock') list(n.body as Node[], { guard: '', parent: id })
      return
    }
    if (FIELDS.has(type)) {
      const id = add(n, 'none', c)
      const value = child(n, 'value')
      if (n.computed) visit(n.key as Node, c)
      if (value && !n.declare) visit(value, { parent: add({ ...value, type: 'field' }, 'field', { ...c, parent: id }, { planting: takesName(value) ? 'none' : 'wrap' }), guard: 'k' })
      return
    }
    if (FUNCTIONS.has(type)) { callable(n, { ...c, parent: add(n, 'none', c) }); return }
    switch (type) {
      case 'FunctionDeclaration': {
        const id = child(n, 'id')
        callable(n, { ...c, parent: add(n, 'none', c, { hoisted: true, unused: !exported.has(n) && !!id && isUnused(String(id.name)) }) })
        return
      }
      case 'ArrowFunctionExpression': {
        const inner = n.body as Node
        each(n.params as Node[], { parent: c.parent, guard: '' })
        if (inner.type === 'BlockStatement') lookAhead(inner, { parent: c.parent, guard: '' })
        else visit(inner, { parent: add({ ...inner, type: 'arrow' }, 'arrow', { ...c, guard: '' }, { planting: 'wrap', value: [inner.start, inner.end] }), guard: '' })
        return
      }
      case 'ConditionalExpression':
        visit(n.test as Node, c)
        branch(n.consequent as Node, 'then', c, 'T')
        branch(n.alternate as Node, 'else', c, 'E')
        return
      case 'LogicalExpression':
        visit(n.left as Node, c)
        branch(n.right as Node, String(n.operator), c, 'R')
        return
      case 'AssignmentPattern': {
        visit(n.left as Node, c)
        const value = n.right as Node
        visit(value, { parent: add({ ...value, type: 'default' }, 'branch', c, takesName(value) ? {} : { planting: 'wrap', value: [value.start, value.end] }), guard: `${c.guard}D` })
        return
      }
      case 'AssignmentExpression': {
        visit(n.left as Node, c)
        const value = n.right as Node
        if (!['||=', '&&=', '??='].includes(String(n.operator))) { visit(value, c); return }
        visit(value, { parent: add({ ...value, type: String(n.operator) }, 'branch', c, takesName(value) ? {} : { planting: 'wrap', value: [value.start, value.end] }), guard: `${c.guard}A` })
        return
      }
      case 'ObjectProperty': {
        if (n.computed) visit(n.key as Node, c)
        const value = n.value as Node
        if (n.shorthand || takesName(value) || /Pattern$/.test(value.type)) visit(value, c)
        else step(value, c)
        return
      }
      case 'ObjectPattern': case 'ArrayPattern':
        for (const x of childrenOf(n)) visit(x.type === 'ObjectProperty' ? x.value as Node : x, c)
        return
      case 'ArrayExpression':
        for (const x of (n.elements as (Node | null)[])) step(x, c)
        return
      case 'CallExpression': case 'NewExpression':
        visit(n.callee as Node, c)
        for (const x of n.arguments as Node[]) step(x, c)
        return
      case 'BinaryExpression':
        visit(n.left as Node, c)
        step(n.right as Node, c)
        return
      case 'TemplateLiteral':
        for (const x of n.expressions as Node[]) step(x, c)
        return
      case 'BlockStatement': case 'StaticBlock':
        list(n.body as Node[], { guard: type === 'StaticBlock' ? 'k' : c.guard, parent: add(n, 'none', c) })
        return
      case 'ClassDeclaration': case 'ClassExpression': {
        const inner = n.body as Node
        const outside = type === 'ClassDeclaration' ? { ...c, parent: add(n, 'none', c) } : c
        const base = child(n, 'superClass')
        if (base) visit(base, outside)
        each(childrenOf(inner), { ...outside, parent: add(inner, 'none', outside) })
        return
      }
      default:
        each(childrenOf(n), c)
    }
  }

  list(program.body as Node[], { parent: null, guard: '' })
  return { sites, steps }
}
