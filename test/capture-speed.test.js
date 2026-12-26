import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { chromium } from '../index.js'

let browser
before(async () => { browser = await chromium.launch({ fast: true }) })
after(async () => { await browser?.close() })

test('a visible selector needs one renderer probe and always a fresh capture', async () => {
  await browser.withPage(async page => {
    await page.setContent('<button>Save</button><button>Other</button>')
    const send = page.send.bind(page)
    const calls = []
    page.send = (method, ...args) => {
      calls.push(method)
      return send(method, ...args)
    }
    const selectors = ['button', 'text=Save', 'role=button[name="Save"]', '//button[1]', page.getByText('Save')]
    let previous
    for (const selector of selectors) {
      calls.length = 0
      const png = await page.screenshot({ selector })
      assert.deepEqual(calls, ['Runtime.evaluate', 'Page.captureScreenshot'])
      if (previous) assert.ok(png.equals(previous))
      previous = png
    }
    await page.evaluate(() => { document.querySelector('button').style.background = 'red' })
    assert.ok(!(await page.screenshot({ selector: 'button' })).equals(previous))
  })
})

test('element capture honors deferred layout, hidden targets and maxPixels', async () => {
  await browser.withPage(async page => {
    await page.setContent('<div hidden id="card"></div>')
    await page.evaluate(() => {
      const card = document.querySelector('#card')
      card.style.cssText = 'position:absolute;top:3.5px;left:2.5px;width:10px;height:20px;background:blue'
      setTimeout(() => { card.hidden = false }, 20)
      Object.defineProperty(document.fonts, 'ready', {
        get() {
          if (card.hidden) throw new Error('waited for fonts too soon')
          return Promise.resolve().then(() => { card.style.width = '75px' })
        },
      })
    })
    const png = await page.screenshot({ selector: '#card' })
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [76, 21])
    const target = page.locator('#card')
    await assert.rejects(page.screenshot({ selector: target, maxPixels: 100 }), /maxPixels/)
    await assert.rejects(page.screenshot({ selector: null }), /locator/)
    await browser.withPage(async other => {
      await assert.rejects(other.screenshot({ selector: target }), /this page/)
    })
    assert.ok(png.equals(await page.screenshot({ selector: target, waitForFonts: false })))
  })
})

test('a selector follows a different matching element after font loading', async () => {
  await browser.withPage(async page => {
    await page.setContent('<div class="target" style="width:16px;height:12px"></div><div style="width:90px;height:60px"></div>')
    await page.evaluate(() => {
      Object.defineProperty(document.fonts, 'ready', {
        get() {
          return Promise.resolve().then(() => {
            const [one, two] = document.querySelectorAll('div')
            one.removeAttribute('class')
            two.className = 'target'
          })
        },
      })
    })
    const png = await page.screenshot({ selector: '.target' })
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [90, 60])
  })
})
