/**
 * Records the README clip from the real tool: node --import tsx scripts/clip.ts <folder for frames>
 * Left is the demo app, right is the live view. Nothing is staged except the drawn mouse pointer.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { stage } from './stage.ts'

const out = path.resolve(process.argv[2]!)
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
const s = await stage()
const LEFT = 420
const RIGHT = 780
const HEIGHT = 700
let frame = 0
const shoot = async (count = 1) => {
  for (let i = 0; i < count; i++) {
    const name = String(frame++).padStart(4, '0')
    await Promise.all([s.app.shot(`${out}/a${name}.png`), s.view.shot(`${out}/v${name}.png`)])
  }
}
const pointer = `(() => { const p = document.createElement('div'); p.id = 'ptr'
  p.innerHTML = '<svg width="28" height="28" viewBox="0 0 24 24"><path d="M5 2l14 11-6.5.8L16 21l-3 1.4-3.3-7.3L5 19z" fill="#111" stroke="#fff" stroke-width="1.5"/></svg>'
  p.style.cssText = 'position:fixed;left:330px;top:600px;z-index:99;pointer-events:none'; document.body.append(p) })()`
const moveTo = async (selector: string, steps = 7) => {
  const [x, y] = JSON.parse(await s.app.eval(`(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return JSON.stringify([r.left + r.width / 2, r.top + r.height / 2]) })()`))
  const [fromX, fromY] = JSON.parse(await s.app.eval(`JSON.stringify([parseFloat(ptr.style.left), parseFloat(ptr.style.top)])`))
  for (let i = 1; i <= steps; i++) {
    const t = 1 - (1 - i / steps) ** 2
    await s.app.eval(`ptr.style.left = '${fromX + (x - fromX) * t}px'; ptr.style.top = '${fromY + (y - fromY) * t}px'`)
    await shoot()
  }
}
const scrollView = async (top: number, steps = 6) => {
  const from = await s.view.eval('scrollY')
  for (let i = 1; i <= steps; i++) { await s.view.eval(`scrollTo(0, ${from + ((top - from) * i) / steps})`); await shoot() }
}
const type = async (text: string) => {
  await s.app.eval(`document.querySelector('input').focus()`)
  for (const key of text) { await s.app.send('Input.insertText', { text: key }); await shoot() }
}

try {
  for (const t of [s.app, s.view]) await t.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await s.app.size(LEFT, HEIGHT)
  await s.view.size(RIGHT, HEIGHT)
  await s.app.eval(pointer)
  await s.view.eval(`document.head.insertAdjacentHTML('beforeend', '<style>::-webkit-scrollbar{display:none}</style>')`)
  await new Promise((r) => setTimeout(r, 800))
  await shoot(14)
  await moveTo('input')
  await type('WELCOME')
  await moveTo('#apply')
  await shoot(2)
  await s.app.eval(`document.querySelector('#apply').click()`)
  await shoot(22)
  await moveTo('.pay')
  await s.app.eval(`document.querySelector('.pay').click()`)
  await shoot(14)
  const top = await s.view.eval(`document.getElementById('file-src/api.ts').getBoundingClientRect().top + scrollY - 70`)
  await scrollView(top)
  await shoot(30)
} finally {
  await s.close()
}

const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import PIL'], { stdio: 'ignore' }).status === 0)
if (!python) throw new Error('The frames are ready, but joining them needs Python with Pillow.')
const joined = spawnSync(python, ['scripts/clip.py', out], { stdio: 'inherit' })
process.exit(joined.status ?? 1)
