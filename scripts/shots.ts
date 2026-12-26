/** Saves screenshots of the live page in its main states: node --import tsx scripts/shots.ts <folder> */
import { stage } from './stage.ts'

const out = process.argv[2]!
const s = await stage()
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
try {
  await s.view.size(900, 1100)
  await pause(600)
  await s.view.shot(`${out}/1-load.png`)
  await s.app.eval('document.querySelector(".pay").click()')
  await pause(900)
  await s.view.shot(`${out}/2-paid.png`)
  await s.view.eval('document.querySelector("#mark").click()')
  await pause(400)
  await s.app.eval('document.querySelector("#apply").click()')
  await pause(900)
  await s.view.shot(`${out}/3-cleared.png`)
  await s.view.size(390, 800)
  await pause(300)
  await s.view.shot(`${out}/4-phone.png`)
  console.log('page width / window width:', await s.view.eval('document.documentElement.scrollWidth + "/" + innerWidth'))
} finally {
  await s.close()
}
process.exit(0)
