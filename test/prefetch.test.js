import assert from 'node:assert/strict'
import { on } from 'node:events'
import { after, before, test } from 'node:test'
import { chromium } from '../index.js'

let browser
before(async () => {
  browser = await chromium.launch({ fast: true, headlessShell: process.env.FEATHER_TEST_SHELL === '1' })
})
after(async () => { await browser?.close() })

const contexts = async () => (await browser.send('Target.getBrowserContexts')).browserContextIds
const options = { prefetch: true, viewport: { width: 400, height: 320 } }

// Wait for the spare to attach without guessing how long Chromium needs.
async function prepareSpare() {
  return browser.withPage(async () => {
    for await (const [event, data] of on(browser, 'cdp', { signal: AbortSignal.timeout(5000) })) {
      if (event === 'Target.attachedToTarget') return data.targetInfo.browserContextId
    }
  }, options)
}

test('a speculative page belongs to a fresh context and never recycles storage', async () => {
  const used = new Set()
  for (let i = 0; i < 6; ++i) {
    await browser.withPage(async page => {
      const context = page.context()
      assert.equal(used.has(context.id), false)
      used.add(context.id)
      assert.deepEqual(browser.contexts(), [context])
      assert.deepEqual(await context.cookies(), [])
      assert.equal(await page.evaluate(() => window.secret), undefined)
      await context.addCookies([{ name: 'value', value: String(i), url: 'https://example.org/' }])
      await page.evaluate(i => { window.secret = i }, i)
      assert.ok((await contexts()).length <= 2)
    }, options)
    assert.deepEqual(browser.contexts(), [])
  }
  await browser.clearPrefetch()
  assert.deepEqual(await contexts(), [])
})

test('changing options after a failed job is safe', async () => {
  await assert.rejects(browser.withPage(() => { throw new Error('test failure') }, options), /test failure/)
  await browser.withPage(async page => {
    assert.equal(await page.evaluate(() => innerWidth), 730)
    assert.equal(await page.evaluate(() => devicePixelRatio), 2)
  }, { prefetch: true, viewport: { width: 730, height: 450 }, deviceScaleFactor: 2 })
  await browser.clearPrefetch()
  await browser.clearPrefetch()
  assert.deepEqual(await contexts(), [])
})

test('overlapping jobs own distinct pages and keep at most one pending spare', async () => {
  const pages = await Promise.all(Array.from({ length: 3 }, () => browser.newPage(options)))
  assert.equal(new Set(pages.map(p => p.context().id)).size, 3)
  assert.equal(browser.contexts().length, 3)
  await Promise.all(pages.map(p => p.close()))
  await browser.clearPrefetch()
  assert.deepEqual(await contexts(), [])
})

test('viewport sweeps can claim a pristine spare and update context defaults', async () => {
  const spare = await prepareSpare()
  const viewport = { width: 622, height: 350 }
  await browser.withPage(async page => {
    assert.equal(page.context().id, spare)
    assert.equal(page.timeout, 2600)
    assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [622, 350])
    const second = await page.context().newPage()
    assert.deepEqual(second.viewportSize(), viewport)
    assert.equal(second.timeout, 2600)
  }, { prefetch: true, viewport, timeout: 2600 })
  await browser.withPage(async page => {
    assert.deepEqual(page.viewportSize(), { width: 1280, height: 720 })
    assert.equal(page.timeout, 10000)
  }, { prefetch: true })
  await browser.clearPrefetch()
  assert.deepEqual(await contexts(), [])
})

test('a pending context changes scale factor and ignores later caller mutation', async () => {
  const spare = await prepareSpare()
  const requested = { ...options, deviceScaleFactor: 2, viewport: { width: 400, height: 320 } }
  const pending = browser.newPage(requested)
  requested.viewport.width = 700
  const page = await pending
  assert.equal(page.context().id, spare)
  assert.equal(await page.evaluate(() => innerWidth), 400)
  assert.equal(page.deviceScaleFactor, 2)
  await page.close()
  await browser.clearPrefetch()
  assert.deepEqual(await contexts(), [])
})

test('unknown context options still discard the pending context', async () => {
  const spare = await prepareSpare()
  await browser.withPage(page => assert.notEqual(page.context().id, spare), { ...options, futureSetting: true })
  await browser.clearPrefetch()
  assert.deepEqual(await contexts(), [])
})

test('invalid reconfiguration releases the spare and its context', async () => {
  await prepareSpare()
  await assert.rejects(browser.newPage({ ...options, viewport: { width: 0, height: 120 } }), /Viewport/)
  assert.deepEqual(await contexts(), [])
  await prepareSpare()
  await assert.rejects(browser.newPage({ ...options, timeout: -1 }), /timeout/)
  assert.deepEqual(await contexts(), [])
  await prepareSpare()
  await assert.rejects(browser.newPage({ ...options, deviceScaleFactor: 0 }), /deviceScaleFactor/)
  assert.deepEqual(await contexts(), [])
  await prepareSpare()
  await assert.rejects(browser.newPage({ ...options, timezoneId: 'No/SuchZone' }), /timezone/i)
  assert.deepEqual(await contexts(), [])
})

test('clear waits for an earlier clear and prevents pending requests from refilling', async () => {
  await prepareSpare()
  const draining = browser.clearPrefetch()
  await browser.clearPrefetch()
  assert.deepEqual(await contexts(), [])
  await draining
  const pending = browser.newPage(options)
  await browser.clearPrefetch()
  const page = await pending
  await page.close()
  assert.deepEqual(await contexts(), [])
})
