import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '../index.js'
import { sweep } from '../lib/sweep.js'

let browser
before(async () => { browser = await chromium.launch({ fast: true }) })
after(async () => { await browser?.close() })

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'feather-sweep-'))
  const page = await browser.newPage({ colorScheme: 'dark', viewport: { width: 220, height: 120 } })
  t.after(() => rm(directory, { recursive: true, force: true }))
  t.after(() => page.close())
  await page.setContent(`<!doctype html>
    <style>
      body { margin: 0; height: 480px; background: rgb(var(--r), var(--g), 64); --g: 100 }
      @media (prefers-color-scheme: dark) { body { --g: 200 } }
    </style>
    <body><input>
    <script>
      function resize() { document.body.style.setProperty('--r', innerWidth < 280 ? 10 : 20) }
      window.addEventListener('resize', resize)
      resize()
    </script>`)
  return { directory, page }
}

async function verify(page, shot, dimensions, rgb) {
  const png = await readFile(shot.path)
  assert.equal(png.length, shot.bytes)
  const decoded = await page.evaluate(async data => {
    const img = new Image()
    img.src = 'data:image/png;base64,' + data
    await img.decode()
    const ctx = new OffscreenCanvas(1, 1).getContext('2d')
    ctx.drawImage(img, 1 - img.width, 1 - img.height)
    return [img.width, img.height, ...ctx.getImageData(0, 0, 1, 1).data]
  }, png.toString('base64'))
  assert.deepEqual(decoded, [...dimensions, ...rgb, 255])
}

test('sweep captures responsive behavior and media CSS on one live document', async t => {
  const { directory, page } = await fixture(t)
  await page.fill('input', 'keep me')
  await page.evaluate(() => scrollTo(0, 300))
  const shots = await page.sweep({
    directory, viewports: [{ width: 180, height: 100 }, { width: 360, height: 400 }],
    colorSchemes: ['dark', 'light'], waitFor: 'input',
  })
  assert.deepEqual(shots.map(s => s.path), [
    '180x100-dark.png', '180x100-light.png', '360x400-dark.png', '360x400-light.png',
  ].map(file => join(directory, file)))
  for (const shot of shots) {
    await verify(page, shot, [shot.width, shot.height],
      [shot.width < 280 ? 10 : 20, shot.colorScheme === 'dark' ? 200 : 100, 64])
  }
  assert.equal(await page.inputValue('input'), 'keep me')
  assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight, scrollY,
    matchMedia('(prefers-color-scheme: dark)').matches]), [220, 120, 300, true])
})

test('sweep can leave media and viewport untouched and capture the full document', async t => {
  const { directory, page } = await fixture(t)
  const [shot] = await page.sweep({ directory, fullPage: true })
  assert.equal(shot.colorScheme, null)
  assert.equal(shot.path, join(directory, '220x120.png'))
  await verify(page, shot, [220, 480], [10, 200, 64])
})

test('sweep snapshots its plan and rejects concurrent changes on the same page', async t => {
  const { directory, page } = await fixture(t)
  const size = { width: 300, height: 100 }
  const colorSchemes = ['light']
  const pending = sweep(page, { directory, viewports: [size], colorSchemes })
  size.width = 1
  colorSchemes.push('dark')
  await assert.rejects(sweep(page, { directory }), /already running/)
  const shots = await pending
  assert.equal(shots.length, 1)
  assert.equal(shots[0].path, join(directory, '300x100-light.png'))
  await verify(page, shots[0], [300, 100], [20, 100, 64])
})

test('a failed sweep restores emulation and invalid plans produce no files', async t => {
  const { directory, page } = await fixture(t)
  const size = { width: 320, height: 200 }
  await assert.rejects(page.sweep({ directory, viewports: [size, size] }), /Duplicate/)
  await assert.rejects(page.sweep({ directory, colorSchemes: ['light', '../x'] }), /colorSchemes/)
  await assert.rejects(page.sweep({ directory, viewports: [size, { width: 0, height: 1 }] }), /positive/)
  await assert.rejects(page.sweep({ directory, viewports: [size], colorSchemes: ['light'], waitFor: '[' }), /selector/i)
  assert.deepEqual(await readdir(directory), [])
  assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight,
    matchMedia('(prefers-color-scheme: dark)').matches]), [220, 120, true])
})
