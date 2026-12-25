import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from '../index.js'

// GPU and software text antialiasing can differ on macOS. Paint the input and
// output state as integer-aligned rectangles and check the actual text via DOM.
const html = `<!doctype html>
<style>
  body { margin: 0; height: 360px; background: white }
  input, button, output { position: absolute; left: 16px; top: 16px; width: 180px; height: 32px;
    appearance: none; background: white; border: 0; border-radius: 0; padding: 0; outline: none;
    color: transparent; caret-color: transparent; overflow: hidden }
  input:not(:placeholder-shown) { background: #ace }
  button { left: 212px; width: 100px; background: #456 }
  output { top: 64px; width: 0; background: black }
</style>
<input placeholder=" "><button>Save</button><output></output>
<script>
  let count = 0
  document.querySelector('button').onclick = event => {
    if (!event.isTrusted) return
    ++count
    document.body.style.background = 'rgb(' + (count * 40) + ', 97, 76)'
    const output = document.querySelector('output')
    output.textContent = document.querySelector('input').value + ' #' + count
    output.style.width = count * 60 + 'px'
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

    // Decode only after the sequence. Check the filled input, progress bar and
    // last pixel, including below the fold.
    for (const [i, png] of images.entries()) {
      const pixels = await page.evaluate(async data => {
        const img = new Image()
        img.src = 'data:image/png;base64,' + data
        await img.decode()
        const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d')
        ctx.drawImage(img, 0, 0)
        const pixel = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data)
        return [img.width, img.height, pixel(24, 24), pixel(img.width - 1, img.height - 1),
          ...[46, 106, 166, 226].map(x => pixel(x, 80))]
      }, png.toString('base64'))
      const bg = i === 0 ? [255, 255, 255, 255] : [40 * Math.min(i, 4), 97, 76, 255]
      const bar = [1, 2, 3, 4].map(n => n <= i ? [0, 0, 0, 255] : bg)
      assert.deepEqual(pixels, [360, i === 5 ? 360 : 144, [170, 204, 238, 255], bg, ...bar], 'frame ' + i)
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
