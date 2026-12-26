import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { checkout } from './checkout.js'

const [driver, executablePath, mode, flags, compression, prefetch, scenario, entry = '../index.js'] = process.argv.slice(2)
const require = createRequire(import.meta.url)
const { chromium } = driver === 'playwright' ? require('playwright') : await import(entry)
const launch = { executablePath, headless: true, chromiumSandbox: true }
if (driver === 'feather') launch.fast = true
else if (flags === 'matched')
  launch.args = ['--disable-frame-rate-limit', '--disable-gpu-vsync', '--disable-gpu-compositing']

const browser = await chromium.launch(launch)
let shared, spare
try {
  console.log(JSON.stringify({ version: browser.version() }))
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, html, viewport, actions: [fill, click, evaluate, capture] } = JSON.parse(line)
    // Never start prefetch during warmups. In the "both" control, implement
    // the same single unused page slot with Playwright's public API.
    const prepare = id > 0 && prefetch !== 'off'
    const page = shared ?? await (spare ?? browser.newPage(driver === 'feather' && prepare
      ? { viewport, prefetch: true } : { viewport }))
    if (driver === 'playwright' && prepare && prefetch === 'both')
      spare = browser.newPage({ viewport })
    if (mode === 'page') shared = page
    await page.setContent(html)
    let value
    if (scenario === 'checkout') value = await checkout(page, fill.value)
    else {
      await page.fill(fill.fill, fill.value)
      await page.click(click.click)
      value = await page.evaluate(evaluate.evaluate)
    }
    if (driver === 'feather' && compression === 'standard') capture.screenshot.optimizeForSpeed = false
    const png = await page.screenshot(capture.screenshot)
    if (id === 0) {
      // On the first warmup only, verify the fixture's trusted-submit indicator.
      const color = await page.evaluate(async data => {
        const img = new Image()
        img.src = 'data:image/png;base64,' + data
        await img.decode()
        const ctx = new OffscreenCanvas(1, 1).getContext('2d')
        ctx.drawImage(img, -700, -340)
        return [...ctx.getImageData(0, 0, 1, 1).data]
      }, png.toString('base64'))
      assert.deepEqual(color, [5, 97, 76, 255])
    }
    if (!shared) await page.close()
    const results = [null, null, value, { path: capture.screenshot.path, bytes: png.length }]
    console.log(JSON.stringify({ id, ok: true, results }))
  }
} finally {
  if (spare) await (await spare).close()
  if (driver === 'feather') await browser.clearPrefetch()
  await browser.close()
}
