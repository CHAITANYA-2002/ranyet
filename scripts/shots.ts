/** Saves screenshots of the live page in its main states: node --import tsx scripts/shots.ts <folder> */
import { stage } from './stage.ts'

const out = process.argv[2]!
const s = await stage()
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const press = async (key: string) => { await s.view.send('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key }); await s.view.send('Input.dispatchKeyEvent', { type: 'keyUp', key }); await pause(200) }
try {
  await s.view.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await s.view.size(1000, 1100)
  await pause(3200)
  await s.view.shot(`${out}/1-load.png`)
  await s.app.eval('document.querySelector(".pay").click()')
  await pause(900)
  await s.view.shot(`${out}/2-paid.png`)
  await pause(2800)
  await press('n')
  await s.view.shot(`${out}/3-next.png`)
  await press('l')
  await s.view.shot(`${out}/4-left.png`)
  await press('l')
  await press('c')
  await pause(400)
  await s.app.eval('document.querySelector("#apply").click()')
  await pause(900)
  await s.view.shot(`${out}/5-cleared.png`)
  await s.view.size(390, 800)
  await pause(300)
  await s.view.shot(`${out}/6-phone.png`)
  await press('?')
  await s.view.shot(`${out}/7-keys.png`)
  console.log('page width / window width:', await s.view.eval('document.documentElement.scrollWidth + "/" + innerWidth'))
} finally {
  await s.close()
}
process.exit(0)
