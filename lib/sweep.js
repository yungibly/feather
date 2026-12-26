import { join } from 'node:path'

const active = new WeakSet()

function plan(viewports, colorSchemes, dpr) {
  if (!Array.isArray(viewports) || !viewports.length) throw new TypeError('Expected a nonempty viewports array')
  const sizes = new Map()
  for (const size of viewports) {
    const { width, height } = size ?? {}
    if (![width, height].every(n => Number.isSafeInteger(n) && n > 0))
      throw new RangeError('Viewport width and height must be positive integers')
    // Reject pathological sizes before asking Chromium to allocate the surface.
    if (Math.round(width * dpr) * Math.round(height * dpr) > 32_000_000)
      throw new RangeError('Viewport exceeds screenshot maxPixels')
    const key = width + 'x' + height
    if (sizes.has(key)) throw new Error('Duplicate viewport: ' + key)
    sizes.set(key, { width, height })
  }
  if (colorSchemes === undefined) return { sizes: sizes.values(), schemes: [null] }
  const schemes = Array.isArray(colorSchemes) ? [...colorSchemes] : []
  if (!schemes.length || new Set(schemes).size !== schemes.length ||
      schemes.some(c => c !== 'light' && c !== 'dark'))
    throw new TypeError('colorSchemes must contain unique light or dark values')
  return { sizes: sizes.values(), schemes }
}

function emulate(page, scheme) {
  return page.send('Emulation.setEmulatedMedia', {
    features: scheme ? [{ name: 'prefers-color-scheme', value: scheme }] : [],
  })
}

// Capture serially so every variant sees one live DOM and only one screenshot
// buffer is needed at a time. Page code can react to resize and media events.
export async function sweep(page, { directory = 'screenshots', viewports = [page.viewportSize()],
  colorSchemes, fullPage = false, waitFor } = {}) {
  if (active.has(page)) throw new Error('A sweep is already running on this page')
  if (typeof directory !== 'string' || !directory.trim()) throw new TypeError('Expected an output directory')
  if (typeof fullPage !== 'boolean') throw new TypeError('fullPage must be a boolean')
  if (waitFor !== undefined && (typeof waitFor !== 'string' || !waitFor.trim()))
    throw new TypeError('waitFor must be a CSS selector')
  // Snapshot caller-supplied arrays once. Filenames must reflect the validated plan.
  const { sizes, schemes } = plan(viewports, colorSchemes, page.deviceScaleFactor)
  const original = page.viewportSize()
  const results = []
  let scheme = page._colorScheme
  let scroll
  active.add(page)
  try {
    for (const { width, height } of sizes) {
      const viewport = page.viewportSize()
      const resize = width !== viewport.width || height !== viewport.height
      // The CLI starts at the first variant. Fold the scroll snapshot into
      // its first readiness check unless emulation could move the origin.
      if (!scroll && (resize || (schemes[0] && schemes[0] !== scheme)))
        scroll = await page.evaluate(() => [scrollX, scrollY])
      if (resize) await page.setViewportSize({ width, height })
      for (const colorScheme of schemes) {
        if (colorScheme && colorScheme !== scheme) {
          await emulate(page, colorScheme)
          scheme = colorScheme
        }
        // Allow resize and matchMedia handlers to run. A previous layout may
        // have clamped the scroll offset, so use the same origin for each shot.
        // Include font readiness in this round trip unless a selector can
        // introduce more fonts. In that case the capture waits after it appears.
        scroll = await page.evaluate(async (origin, fonts) => {
          const [left, top] = origin ?? [scrollX, scrollY]
          await new Promise(requestAnimationFrame)
          if (scrollX !== left || scrollY !== top) scrollTo({ left, top, behavior: 'instant' })
          if (fonts) await document.fonts.ready
          return [left, top]
        }, scroll, !waitFor)
        if (waitFor) await page.waitForSelector(waitFor)
        const suffix = colorScheme ? '-' + colorScheme : ''
        const path = join(directory, width + 'x' + height + suffix + '.png')
        const bytes = (await page.screenshot({ path, fullPage, waitForFonts: !!waitFor })).length
        results.push({ path, width, height, colorScheme, bytes })
      }
    }
    return results
  } finally {
    try {
      if (scroll && !page.isClosed()) {
        const viewport = page.viewportSize()
        if (viewport.width !== original.width || viewport.height !== original.height) await page.setViewportSize(original)
        if (scheme !== page._colorScheme) await emulate(page, page._colorScheme)
        await page.evaluate(([left, top]) => scrollTo({ left, top, behavior: 'instant' }), scroll)
      }
    } finally {
      active.delete(page)
    }
  }
}
