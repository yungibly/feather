// Run with node examples/fast.mjs after installing Playwright's Headless Shell.
// Every job owns its own context. Pass --desktop to try full desktop Chromium.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'feather-cdp'

const html = await readFile(new URL('weather.html', import.meta.url), 'utf8')
const browser = await chromium.launch({
  headlessShell: !process.argv.includes('--desktop'),
  fast: true,
})
try {
  for (const day of ['today', 'tomorrow']) {
    const output = await browser.withPage(async page => {
      await page.setContent(html)
      await page.click('#' + day)
      const temperature = await page.textContent('output')
      assert.equal(temperature, day === 'today' ? '12°' : '17°')
      const path = 'forecast/' + day + '.png'
      await page.screenshot({ path })
      return { day, temperature, path }
    }, { viewport: { width: 960, height: 600 }, prefetch: true })
    console.log(JSON.stringify(output))
  }
} finally {
  await browser.close()
}
