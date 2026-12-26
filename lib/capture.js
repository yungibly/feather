import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, extname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { binaryResponse } from './connection.js'
import { Locator } from './dom.js'
import { extended, matches } from './selectors.js'

// Chromium's background override applies to the whole target. Keep captures on
// one page ordered while allowing different pages to encode in parallel.
const pending = new WeakMap()
function capture(page, path, render) {
  const run = async () => {
    if (path !== undefined && (typeof path !== 'string' || !path))
      throw new TypeError('path must be a non-empty string')
    const { data } = await render()
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, 'base64')
    if (path) {
      try {
        await writeFile(path, bytes)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, bytes)
      }
    }
    return bytes
  }
  const current = (pending.get(page) ?? Promise.resolve()).then(run, run)
  pending.set(page, current)
  return current.finally(() => {
    if (pending.get(page) === current) pending.delete(page)
  })
}

async function fontsReady(page) {
  await page.evaluate(async () => { await document.fonts.ready })
}

// This runs in the renderer. Check visibility before waiting for fonts, then
// read the final geometry in the same round trip. A late font can move text.
async function measure(find, index, fonts) {
  function box() {
    const list = find()
    if (index === null && list.length > 1) throw new Error(`Locator matched ${list.length} elements`)
    const element = Array.prototype.at.call(list, index ?? 0)
    if (!element) return null
    const rect = element.getBoundingClientRect()
    return rect.width && rect.height && getComputedStyle(element).visibility === 'visible' ? rect : null
  }
  let bounds = box()
  if (!bounds) return null
  if (fonts) {
    await document.fonts.ready
    bounds = box()
    if (!bounds) return null
  }
  // Round outwards and clip to the document origin.
  const x = Math.max(0, Math.floor(bounds.left + scrollX))
  const y = Math.max(0, Math.floor(bounds.top + scrollY))
  const width = Math.ceil(bounds.right + scrollX) - x
  const height = Math.ceil(bounds.bottom + scrollY) - y
  return { x, y, width, height }
}

async function selectorBounds(page, selector, fonts) {
  const target = typeof selector === 'string' ? page.locator(selector).first() : selector
  if (!(target instanceof Locator) || target.page !== page)
    throw new TypeError('selector must be a string or a locator from this page')
  const { css, index } = target
  // Strings use the first match. Avoid building a NodeList of every match
  // on large pages. Re-run the lookup after fonts settle in case the page
  // replaced the node while the renderer was waiting.
  const query = index === 0 && !extended(css) ? `[document.querySelector(${JSON.stringify(css)})]` : matches(css)
  const source = `(${measure})(() => ${query}, ${JSON.stringify(index)}, ${!!fonts})`
  let bounds
  try {
    bounds = await page.evaluate(source)
  } catch (error) {
    if (!/Execution context was destroyed|Cannot find (default )?(execution )?context|Inspected target navigated/i.test(error.message))
      throw error
  }
  if (bounds) return bounds
  await target.waitFor({ state: 'visible' })
  bounds = await page.evaluate(source)
  if (!bounds) throw new Error(`No visible element matching ${css}`)
  return bounds
}

async function region(page, { fullPage, clip, selector, waitForFonts }, factor) {
  if (selector !== undefined) {
    const bounds = await selectorBounds(page, selector, waitForFonts)
    return { ...bounds, scale: factor }
  }
  if (waitForFonts) await fontsReady(page)
  if (clip !== undefined) {
    const { x, y, width, height } = clip ?? {}
    return { x, y, width, height, scale: factor }
  }
  if (fullPage) {
    const { cssContentSize } = await page.send('Page.getLayoutMetrics')
    return { ...cssContentSize, scale: factor }
  }
  if (factor !== 1) {
    const { cssVisualViewport: v } = await page.send('Page.getLayoutMetrics')
    return { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight, scale: v.scale * factor }
  }
}

export function screenshot(page, { type, path, quality, fullPage, selector, clip, omitBackground,
  scale = 'device', maxPixels = 32_000_000, waitForFonts = true, optimizeForSpeed } = {}) {
  return capture(page, path, async () => {
    const ext = type ?? (extname(path ?? '').slice(1).toLowerCase() || 'png')
    const format = ext === 'jpg' ? 'jpeg' : ext
    if (!['png', 'jpeg', 'webp'].includes(format))
      throw new TypeError('Screenshot type must be png, jpeg or webp')
    if (quality !== undefined && (format === 'png' || !Number.isInteger(quality) || quality < 0 || quality > 100))
      throw new TypeError('quality must be an integer from 0 to 100 for jpeg or webp')
    if (omitBackground && format === 'jpeg') throw new TypeError('JPEG cannot be transparent')
    if (scale !== 'device' && scale !== 'css') throw new TypeError('scale must be device or css')
    if (!Number.isSafeInteger(maxPixels) || maxPixels < 1) throw new TypeError('maxPixels must be a positive integer')
    if ([fullPage, clip !== undefined, selector !== undefined].filter(Boolean).length > 1)
      throw new TypeError('Use only one of fullPage, clip and selector')

    const revision = page._captureRevision
    const factor = scale === 'css' ? 1 / page.deviceScaleFactor : 1
    const area = await region(page, { fullPage, clip, selector, waitForFonts }, factor)
    const { x, y, width, height } = area ?? { x: 0, y: 0, ...page.viewportSize() }
    const ratio = page.deviceScaleFactor * (area?.scale ?? 1)
    const w = Math.round(width * ratio)
    const h = Math.round(height * ratio)
    if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || w < 1 || h < 1)
      throw new RangeError('Invalid screenshot region. Use non-negative x/y and positive width/height')
    if (w * h > maxPixels) throw new RangeError(`Screenshot ${w}×${h} exceeds maxPixels (${maxPixels})`)

    if (omitBackground) {
      await page.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } })
    }
    const request = {
      [binaryResponse]: true,
      format, quality, captureBeyondViewport: !!area, clip: area,
      // The fast PNG encoder trades file size for CPU, preserving the pixels.
      optimizeForSpeed: optimizeForSpeed ?? (format === 'png' && page.context().browser()._fast),
    }
    try {
      return await page.send('Page.captureScreenshot', request)
    } catch (error) {
      // A new compositor surface can be temporarily unavailable after device
      // emulation. Retry one fixed region, never a stale element/document crop.
      const stale = () => page.signal.aborted || page._captureRevision !== revision
      if (fullPage || selector !== undefined || stale() || error.code !== -32000 ||
          error.message !== 'Page.captureScreenshot: Unable to capture screenshot') throw error
      await delay(16)
      if (stale()) throw error
      const result = await page.send('Page.captureScreenshot', request)
      if (stale()) throw error
      return result
    } finally {
      if (omitBackground && !page.signal.aborted) await page.send('Emulation.setDefaultBackgroundColorOverride')
    }
  })
}

export function pdf(page, { path, waitForFonts = true, ...params } = {}) {
  return capture(page, path, async () => {
    if (waitForFonts) await fontsReady(page)
    return page.send('Page.printToPDF', { ...params, transferMode: 'ReturnAsBase64', [binaryResponse]: true })
  })
}
