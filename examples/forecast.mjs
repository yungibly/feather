import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'

// node bin/feather.js run examples/forecast.mjs
export default async function forecast(page) {
  await page.setViewportSize({ width: 960, height: 600 })
  await page.setContent(await readFile(new URL('weather.html', import.meta.url), 'utf8'))
  await page.locator('#tomorrow').click()
  const temperature = await page.textContent('output')
  assert.equal(temperature, '17°')
  const path = 'forecast.png'
  await page.screenshot({ path })
  return { temperature, path }
}
