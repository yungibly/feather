// Run the benchmark's fixed four actions through either library's public API.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'

const [driver, executablePath, sandbox, mode] = process.argv.slice(2)
const require = createRequire(import.meta.url)
const rss = () => process.memoryUsage.rss() / 2 ** 20
const initialMiB = rss()
const { chromium } = driver === 'playwright' ? require('playwright') : await import('../index.js')
const importMiB = rss() - initialMiB
const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: sandbox === 'on' })
let probe
try {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, html, viewport, actions: [fill, click, evaluate, capture] } = JSON.parse(line)
    const page = await browser.newPage({ viewport })
    await page.setContent(html)
    await page.fill(fill.fill, fill.value)
    await page.click(click.click)
    const text = await page.evaluate(evaluate.evaluate)
    const png = await page.screenshot(capture.screenshot)
    if (mode === 'probe') {
      probe = { chromium: browser.version(), initialMiB, importMiB, driverMiB: rss(), tree: processTree() }
      // Decode one actual screenshot per driver, outside the timing loop.
      const sample = await page.evaluate(async data => {
        const image = new Image()
        image.src = 'data:image/png;base64,' + data
        await image.decode()
        const ctx = document.createElement('canvas').getContext('2d')
        ctx.drawImage(image, -700, -340)
        return [...ctx.getImageData(0, 0, 1, 1).data]
      }, png.toString('base64'))
      assert.deepEqual(sample, [5, 97, 76, 255])
    }
    await page.close()
    const results = [null, null, text, { path: capture.screenshot.path, bytes: png.length }]
    console.log(JSON.stringify({ id, ok: true, results }))
  }
} finally {
  await browser.close()
}
const { user, system } = process.cpuUsage()
console.log(JSON.stringify({ stats: probe ?? {
  driverCpuMs: (user + system) / 1000,
  driverPeakMiB: process.resourceUsage().maxRSS / 1024,
} }))

// Restrict the snapshot to this worker and descendants, omitting ps itself.
function processTree() {
  if (process.platform !== 'linux') return null
  const ps = spawnSync('ps', ['-e', '-o', 'pid=,ppid=,rss='], { encoding: 'utf8' })
  if (ps.status !== 0) return null
  const rows = ps.stdout.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number))
  const pids = new Set([process.pid])
  for (const parent of pids) {
    for (const [pid, ppid, size] of rows) {
      if (ppid === parent && pid !== ps.pid && size > 0) pids.add(pid)
    }
  }
  if (pids.size < 2) return null
  const rssKiB = rows.reduce((sum, [pid, , rss]) => sum + (pids.has(pid) ? rss : 0), 0)
  let pssMiB = 0
  try {
    for (const pid of pids) {
      const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8')
      pssMiB += Number(rollup.match(/^Pss:\s+(\d+)/m)[1]) / 1024
    }
  } catch { pssMiB = null } // A descendant may exit or restrict access. Never report partial PSS.
  return { processes: pids.size, rssSumMiB: rssKiB / 1024, pssMiB }
}
