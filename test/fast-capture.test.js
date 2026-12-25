import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from '../index.js'

const html = `<!doctype html>
<style>
  body { margin: 0; height: 360px; padding: 16px; box-sizing: border-box; background: white }
  input, button { appearance: none; background: white; color: black; border: 1px solid;
    font: 16px sans-serif; padding: 5px; outline: none; caret-color: transparent }
  output { display: block; margin-top: 10px }
</style>
<input><button>Save</button><output></output>
<script>
  let count = 0
  document.querySelector('button').onclick = event => {
    if (!event.isTrusted) return
    ++count
    document.body.style.background = 'rgb(' + (count * 40) + ', 97, 76)'
    document.querySelector('output').textContent = document.querySelector('input').value + ' #' + count
  }
</script>`

async function captures(options, optimizeForSpeed) {
  const browser = await chromium.launch(options)
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 144 } })
    const shot = (fullPage = false) => page.screenshot({ fullPage, optimizeForSpeed })
    await page.setContent(html)
    await page.fill('input', 'Orchid')
    const images = [await shot()]
    assert.equal(await page.inputValue('input'), 'Orchid')
    for (let i = 1; i <= 4; ++i) {
      await page.click('button')
      // Capture immediately so a late compositor update cannot hide a stale frame.
      images.push(await shot())
      assert.equal(await page.textContent('output'), 'Orchid #' + i)
    }
    images.push(await shot(true))

    // Decode only after the sequence. Check the last pixel, including below the fold.
    for (const [i, png] of images.entries()) {
      const pixel = await page.evaluate(async data => {
        const img = new Image()
        img.src = 'data:image/png;base64,' + data
        await img.decode()
        const ctx = new OffscreenCanvas(1, 1).getContext('2d')
        ctx.drawImage(img, 1 - img.width, 1 - img.height)
        return [img.width, img.height, ...ctx.getImageData(0, 0, 1, 1).data]
      }, png.toString('base64'))
      const rgb = i === 0 ? [255, 255, 255] : [40 * Math.min(i, 4), 97, 76]
      assert.deepEqual(pixel, [360, i === 5 ? 360 : 144, ...rgb, 255], 'frame ' + i)
    }
    return images
  } finally {
    await browser.close()
  }
}

test('fast capture matches ordinary PNG bytes after each trusted click', async () => {
  const baseline = await captures()
  const fast = await captures({ fast: true }, false)
  const quickPNG = await captures({ fast: true })
  for (const [i, png] of fast.entries()) {
    assert.ok(png.equals(baseline[i]), 'PNG mismatch at frame ' + i)
    if (i) assert.ok(!png.equals(fast[i - 1]), 'stale PNG at frame ' + i)
    if (i) assert.ok(!quickPNG[i].equals(quickPNG[i - 1]), 'stale fast PNG at frame ' + i)
  }
})
