// Deterministic local visual comparison. Neither library modifies the page
// for screenshots, and both use the very same installed Chromium binary.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { chromium } from '../index.js'

const playwright = createRequire(import.meta.url)('playwright')
const html = await readFile(new URL('../examples/weather.html', import.meta.url), 'utf8')
const executablePath = chromium.executablePath()
const cases = [
  { width: 960, height: 600, deviceScaleFactor: 1 },
  { width: 390, height: 320, deviceScaleFactor: 2 },
]

async function render(driver) {
  const browser = await driver.launch({ executablePath, headless: true, chromiumSandbox: true })
  const captures = new Map()
  try {
    for (const { width, height, deviceScaleFactor } of cases) {
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor })
      await page.setContent(html)
      await page.click('#tomorrow')
      assert.equal(await page.textContent('output'), '17°')
      for (const fullPage of [false, true]) {
        const name = `${width}×${height} @${deviceScaleFactor}x ${fullPage ? 'document' : 'viewport'}`
        captures.set(name, await page.screenshot({ fullPage }))
      }
      await page.close()
    }
  } finally {
    await browser.close()
  }
  return captures
}

const baseline = await render(playwright.chromium)
const current = await render(chromium)
for (const [name, png] of baseline) {
  assert.ok(png.equals(current.get(name)), 'PNG bytes differ: ' + name)
  console.log(name, 'identical', png.length, 'bytes')
}
