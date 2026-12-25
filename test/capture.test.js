import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '../index.js'
import { decodeCapture } from '../lib/connection.js'

let browser
after(async () => { await browser?.close() })

async function open(t, html, deviceScaleFactor = 1) {
  browser ??= await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 180, height: 100 }, deviceScaleFactor })
  t.after(() => page.close())
  await page.setContent('<!doctype html>' + html)
  return page
}

function dimensions(png) {
  assert.ok(Buffer.isBuffer(png))
  assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a')
  return [png.readUInt32BE(16), png.readUInt32BE(20)]
}

const header = '{"id":7,"result":{"data":"'
const trailer = '"},"sessionId":"ABC"}'

test('fragmented CDP image data handles base64 boundaries', () => {
  for (const n of [253, 254, 255]) {
    const source = Buffer.from(Array.from({ length: n }, (_, i) => 255 - i))
    const data = source.toString('base64')
    // The terminating NUL can arrive on its own.
    assert.deepEqual(decodeCapture([header + data + trailer], 7, 'ABC'), source)
    const parts = [header, ...data.slice(0, -5), data.slice(-5) + trailer]
    assert.deepEqual(decodeCapture(parts, 7, 'ABC'), source)
    for (let i = 0; i <= data.length - 4; i++) {
      const chunks = [header + data.slice(0, i), data.slice(i) + trailer]
      assert.deepEqual(decodeCapture(chunks, 7, 'ABC'), source)
    }
  }
})

test('fragmented CDP image fallback preserves the entire frame for JSON parsing', () => {
  // Split the final quartet or discover unfamiliar JSON after decoding a prefix.
  // Escapes and extra fields are aligned to get past the base64 length check.
  const data = 'AQID////AA=='
  const escaped = data.replaceAll('/', '\\/')
  for (const chunks of [
    [header.slice(0, 4), header.slice(4) + data + trailer],
    [header + data + trailer.slice(0, 4), trailer.slice(4)],
    [header, data + trailer.replace('ABC', 'XYZ')],
    [header + data.slice(0, -2), '==' + trailer],
    [header + data, trailer],
    [header + escaped.slice(0, 4), escaped[4], escaped.slice(5) + trailer],
    [header + data, '","extras":"', 'AAAA' + trailer],
  ]) {
    const original = chunks.join('')
    assert.equal(decodeCapture(chunks, 7, 'ABC'), undefined)
    assert.equal(chunks.join(''), original)
    assert.equal(JSON.parse(chunks.join('')).result.data, data)
  }
})

test('large screenshots match raw CDP data without changing its return type', async t => {
  const page = await open(t, '<style>body{margin:0}canvas{display:block}</style><canvas width="480" height="360"></canvas>')
  await page.evaluate(() => {
    const ctx = document.querySelector('canvas').getContext('2d')
    const image = ctx.createImageData(480, 360)
    let state = 1
    for (let i = 0; i < image.data.length; ++i) {
      state = Math.imul(state, 1664525) + 1013904223
      image.data[i] = i % 4 === 3 ? 255 : state >>> 24
    }
    ctx.putImageData(image, 0, 0)
  })
  for (const type of ['png', 'jpeg']) {
    const clip = { x: 0, y: 0, width: 480, height: 360, scale: 1 }
    const { data } = await page.send('Page.captureScreenshot', { format: type, captureBeyondViewport: true, clip })
    assert.equal(typeof data, 'string')
    assert.ok(data.length > 64 * 1024)
    const image = await page.screenshot({ type, fullPage: true })
    assert.ok(image.equals(Buffer.from(data, 'base64')), type)
  }
})

// Use a real decoder to check the captured pixels, independent of PNG encoding.
function pixel(page, png) {
  return page.evaluate(async data => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + data
    await image.decode()
    const context = new OffscreenCanvas(1, 1).getContext('2d')
    context.drawImage(image, 0, 0)
    return Array.from(context.getImageData(0, 0, 1, 1).data)
  }, png.toString('base64'))
}

test('captures viewport, document, element and clip at the requested pixel density', async t => {
  const page = await open(t, `<style>
    body { margin: 0; height: 600px; background: blue }
    aside { position: absolute; left: 0; top: 240px; width: 70px; height: 33px; background: red }
  </style><aside></aside>`, 2)
  const element = await page.screenshot({ selector: 'aside' })
  assert.deepEqual(dimensions(element), [140, 66])
  assert.deepEqual(await pixel(page, element), [255, 0, 0, 255])
  await page.evaluate(() => scrollTo(0, 240))
  assert.deepEqual(dimensions(await page.screenshot()), [360, 200])
  const viewport = await page.screenshot({ scale: 'css' })
  assert.deepEqual(dimensions(viewport), [180, 100])
  assert.deepEqual(await pixel(page, viewport), [255, 0, 0, 255])
  const full = await page.screenshot({ fullPage: true })
  assert.deepEqual(dimensions(full), [360, 1200])
  assert.deepEqual(await pixel(page, full), [0, 0, 255, 255])
  const clip = await page.screenshot({ clip: { x: 2, y: 248, width: 40, height: 10 }, scale: 'css' })
  assert.deepEqual(dimensions(clip), [40, 10])
  assert.deepEqual(await pixel(page, clip), [255, 0, 0, 255])
  assert.equal(await page.evaluate(() => scrollY), 240)
})

test('transparent capture cannot leak its override into a concurrent capture', async t => {
  const page = await open(t, '<body></body>')
  const [transparent, opaque] = await Promise.all([
    page.screenshot({ omitBackground: true }),
    page.screenshot({ optimizeForSpeed: true, waitForFonts: false }),
  ])
  assert.equal((await pixel(page, transparent))[3], 0)
  assert.deepEqual(await pixel(page, opaque), [255, 255, 255, 255])
})

test('saves JPEG, WebP and PDF data in the requested formats', async t => {
  const page = await open(t, '<p>Print me</p>')
  const dir = await mkdtemp(join(tmpdir(), 'feather-capture-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'reports', 'photo.jpg')
  const jpeg = await page.screenshot({ path, quality: 85 })
  assert.equal(jpeg.toString('hex', 0, 3), 'ffd8ff')
  assert.deepEqual(await readFile(path), jpeg)
  const webp = await page.screenshot({ type: 'webp', quality: 60 })
  assert.equal(webp.toString('ascii', 8, 12), 'WEBP')
  const pdfPath = join(dir, 'report.pdf')
  const pdf = await page.pdf({ path: pdfPath, printBackground: true, landscape: true })
  assert.equal(pdf.toString('ascii', 0, 5), '%PDF-')
  assert.deepEqual(await readFile(pdfPath), pdf)
})

test('enforces limits before requesting a large surface and recovers after errors', async t => {
  const page = await open(t, '<body style="height:300000px"></body>', 2)
  await assert.rejects(page.screenshot({ fullPage: true }), /maxPixels/)
  await assert.rejects(page.screenshot({ maxPixels: 18000 }), /maxPixels/)
  await assert.rejects(page.screenshot({ fullPage: true, selector: 'p' }), /only one/)
  await assert.rejects(page.screenshot({ quality: 90 }), /quality/)
  await assert.rejects(page.screenshot({ type: 'jpeg', quality: -1 }), /quality/)
  await assert.rejects(page.screenshot({ clip: { x: 0, y: 0, width: 0, height: 8 } }), /region/)
  assert.deepEqual(dimensions(await page.screenshot({ maxPixels: 18000, scale: 'css' })), [180, 100])
})
