import { test } from 'node:test'
import assert from 'node:assert/strict'
import { table, verdict } from './core.ts'

/** Every line starts with the expected letter: R ran, P partial, N never, U unsure, . neutral. */
const check = (name: string, spec: string) => test(name, () => {
  const rows = spec.replace(/^\n/, '').replace(/\n\s*$/, '').split('\n')
  const text = rows.map((r) => r.slice(2)).join('\n')
  const { letters, code } = verdict('a.js', text)
  assert.deepEqual(table(text, letters), rows, code)
})

check('code after an error did not run', `
. function crash(input) {
.   let r
R   r = JSON.parse(input)
N   const after = r.x
N   return after
. }
R try { crash('{bad') } catch (e) {}
`)
check('both sides of a condition without calls', `
R const cond = false, u = undefined
R const label = cond
N   ? 'admin'
R   : 'user'
R if (cond &&
N   u.name) label.at(0)
R const o = { c: 'set' ??
N   'never evaluated' }
P const one = cond ? 1 : 2
R const both = [true, false].map((x) => x ? 1 : 2)
`)
check('arrows that return arrows', `
R const curry = (a) => (b) =>
N   a + b
R curry(1)
R const sel = (id) => (state) =>
N   state.items[id]
R sel(1)
R function useEff(cb) { return cb() }
R useEff(() => {
R   curry(1)
R   return () =>
N     curry('cleanup')
. })
`)
check('a long statement that stops halfway', `
. function load(user) {
R   const payload = {
R     name: user.name,
R     profile: JSON.parse('{'),
N     when: user.time,
N     tz: user.tz,
N     kind: 'x',
.   }
N   return payload
. }
R try { load({}) } catch {}
. function list(p) {
R   return [
R     p.first,
R     JSON.parse('{bad'),
N     p.second,
.   ]
. }
R try { list({}) } catch {}
. function fine(p) {
R   return [
R     p.first,
R     [1, 2],
.   ]
. }
R fine({})
`)
check('loops: an update that never ran, bodies, labels', `
R for (
R   let i = 0;
R   i < 0;
N   i++
. ) {
N   console.log(i)
. }
R outer: for (const a of [1, 2]) {
R   for (const b of [1, 2]) {
R     if (b === 1) continue outer
N     console.log(a)
.   }
. }
R let n = 2
R while (n) n--
R do n++; while (n < 2)
P for (let i = 0; i < 1; i++) break
`)
check('conditions without braces and else if chains', `
. function route(kind) {
R   if (kind === 'a')
N     return 'A'
R   else if (kind === 'b')
R     return 'B'
N   return 'D'
. }
R route('b')
`)
check('switch, try, finally and early return', `
. function f(k) {
R   switch (String(k)) {
.     case 'a':
R       const y = k
R       return () => y
.     case 'b':
N       return 2
.     default:
N       return 3
.   }
. }
P f('a')
. function g() {
.   try {
R     return 1
.   } finally {
R     f('b')
.   }
N   f('c')
. }
R g()
`.replace("P f('a')", "R f('a')").replace('N       return 2', 'R       return 2').replace('N   f(\'c\')', 'N   f(\'c\')').replace('R       return () => y', 'P       return () => y'))
check('classes: fields, static members, getters, private names', `
. class A {
.   /* c8 ignore next */ static { globalThis.q = 1 }
R   a = Math.abs(1)
.   b = () => {
R     return this.a
.   }
.   #p = 1
.   get p() { return this.#p }
N   set p(v) { this.#p = v }
.   static make() {
R     return new A()
.   }
. }
R A.make().b()
R const S = class extends A {}
R new S().p
`.replace('.   /* c8 ignore next */ static', 'R   /* c8 ignore next */ static').replace('.   get p() {', 'R   get p() {').replace('.   #p = 1', 'R   #p = 1').replace('.   b = () => {', 'R   b = () => {'))
check('defaults and optional chaining', `
R const { a = 1, b = Math.max(1, 2) } = { a: 5 }
. function d(x = 1, y = 2) {
R   return x + y
. }
R d(5)
R const obj = null
R obj?.foo(1)
R obj?.x.y
R const m = obj?.
U   missing(1)
`.replace('R const { a', 'P const { a').replace('. function d', 'P function d'))
check('a default that was not needed, in a function that ran', `
P function d(x = 1) {
R   return x
. }
R d(5)
N function e(x = 1) {
N   return x
. }
. export_: 0
`.replace('. export_: 0', 'R [d, e].length'))
check('functions nobody calls', `
. function used() {
R   return 1
. }
. function unused() {
N   return 2
. }
R used()
`)
check('generators and async code', `
. function* gen() {
R   yield 1
N   yield 2
. }
R gen().next()
. async function later() {
R   await new Promise(() => {})
N   console.log('never')
. }
R later()
`)

test('planting keeps names, values, this and strictness', () => {
  const text = `
const f = () => 1
const o = { m: () => 2, k: function () {}, c: class {} }
let q; q ||= () => 3
const { z = () => 4 } = {}
class K { h = () => 5; static s = class {} }
const t = { v: 7, get() { return this.v } }
const strict = (function () { 'use strict'; return this })()
return [f.name, o.m.name, o.k.name, o.c.name, q.name, z.name, new K().h.name, K.s.name, (true ? t : null).get(), strict, ((a, b = 1) => a + b).length, (() => ({ a: 1 }))().a].join()`
  const { result, code } = verdict('n.js', text)
  assert.equal(result, 'f,m,k,c,q,z,h,s,7,,1,1', code)
})

test('statements that rely on line breaks instead of semicolons still parse and run', () => {
  const text = `
let log = []
const a = 1
;[1, 2].forEach((x) => log.push(x))
const b = a
if (b) log.push('if')
else log.push('else')
do log.push('do')
while (log.length < 5)
var c = a, d = b
return log.join() + c + d`
  assert.equal(verdict('s.js', text).result, '1,2,if,do,do11')
})
