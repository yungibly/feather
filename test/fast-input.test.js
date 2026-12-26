import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from '../index.js'

let browser
before(async () => { browser = await chromium.launch({ fast: true }) })
after(async () => { await browser?.close() })

test('fast clicks preserve trusted event order as the document changes', async () => {
  await browser.withPage(async page => {
    const save = page.locator('button')
    for (const value of ['A', 'B', 'C']) {
      await page.setContent(`
        <form><input><button>Save</button><output></output></form>
        <script>
          window.events = []
          for (const type of ['input', 'mousemove', 'mousedown', 'mouseup', 'click', 'submit'])
            document.addEventListener(type, e => events.push([e.type, e.isTrusted]))
          document.querySelector('form').onsubmit = e => {
            e.preventDefault()
            document.querySelector('output').textContent = document.querySelector('input').value
          }
        </script>
      `)
      await page.fill('input', value)
      assert.equal(await save.click(), undefined)
      assert.equal(await page.textContent('output'), value)
      assert.deepEqual(await page.evaluate(() => window.events), [
        ['input', true], ['mousemove', true], ['mousedown', true],
        ['mouseup', true], ['click', true], ['submit', true],
      ])
    }
  })
})

test('fast input respects overlays and preserves multi-click details', async () => {
  await browser.withPage(async page => {
    await page.setContent(`
      <button onclick="window.details.push(event.detail)">Click</button>
      <div style="position:fixed;inset:0" onclick="window.details.push('overlay')"></div>
      <script>window.details = []</script>
    `)
    await assert.rejects(page.click('button', { timeout: 250 }), /covered/)
    assert.deepEqual(await page.evaluate(() => window.details), [])
    await page.evaluate(() => document.querySelector('div').remove())
    await page.click('button')
    await page.click('button', { clickCount: 2 })
    assert.deepEqual(await page.evaluate(() => window.details), [1, 1, 2])
  })
})
