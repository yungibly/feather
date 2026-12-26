import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'feather-cdp'

// node --test examples/forecast.test.mjs
const html = await readFile(new URL('weather.html', import.meta.url), 'utf8')
let browser
before(async () => { browser = await chromium.launch() })
after(async () => { await browser?.close() })

for (const width of [390, 1280]) {
  test(`forecast toggle at ${width}px`, () => browser.withPage(async page => {
    await page.setContent(html)
    assert.equal(await page.textContent('output'), '12°')
    await page.click('#tomorrow')
    assert.equal(await page.textContent('output'), '17°')
    assert.equal(await page.getAttribute('#tomorrow', 'aria-pressed'), 'true')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
  }, { viewport: { width, height: 800 } }))
}
