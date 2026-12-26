import assert from 'node:assert/strict'
import { test } from 'node:test'
import { binaryResponse } from '../lib/connection.js'
import { Page } from '../lib/page.js'

const background = 'Emulation.setDefaultBackgroundColorOverride'
const capture = 'Page.captureScreenshot'
const message = 'Page.captureScreenshot: Unable to capture screenshot'
const failure = (code = -32000, text = message) => Object.assign(new Error(text), { code })
const clip = { x: 4, y: 8, width: 50, height: 32 }
const options = { type: 'webp', quality: 87, clip, scale: 'css', omitBackground: true, waitForFonts: false }

// Keep real page lifecycle and screenshot handling. Only replace the CDP transport.
function setup(reply) {
  const browser = { _fast: true, _sessions: new Map(), _connection: { cancel() {} } }
  const page = new Page({ browser: () => browser, _pages: new Set() }, 'frame', 'session')
  page.deviceScaleFactor = 2
  page.viewportSize = () => ({ width: 400, height: 450 })
  const calls = []
  let attempt = 0
  page.send = async (method, params) => {
    calls.push([method, params])
    if (method === capture) return reply(++attempt, page)
    if (method === 'Page.getLayoutMetrics') return { cssContentSize: clip }
    if (method === 'Emulation.setDeviceMetricsOverride') return
    assert.equal(method, background)
  }
  return { page, calls }
}

test('a normal viewport capture can recover once without changing the PNG encoder', async () => {
  const { page, calls } = setup(attempt => {
    if (attempt === 1) throw failure()
    return { data: 'YWJj' }
  })
  assert.deepEqual(await page.screenshot({ waitForFonts: false }), Buffer.from('abc'))
  assert.deepEqual(calls.map(([method]) => method), [capture, capture])
  assert.deepEqual(calls[0][1], calls[1][1])
  assert.equal(calls[0][1].format, 'png')
  assert.equal(calls[0][1].captureBeyondViewport, false)
  assert.equal(calls[0][1].optimizeForSpeed, true)
})

test('a transient surface failure retries the same capture inside one transparent override', async () => {
  const data = Buffer.from('captured')
  const { page, calls } = setup(attempt => {
    if (attempt === 1) throw failure()
    return { data }
  })
  assert.deepEqual(await page.screenshot(options), data)
  const params = { [binaryResponse]: true, format: 'webp', quality: 87, captureBeyondViewport: true,
    clip: { ...clip, scale: 0.5 }, optimizeForSpeed: false }
  assert.deepEqual(calls, [
    [background, { color: { r: 0, g: 0, b: 0, a: 0 } }],
    [capture, params], [capture, params], [background, undefined],
  ])
})

test('persistent capture failures stop after one retry and restore the background', async () => {
  const { page, calls } = setup(() => { throw failure() })
  await assert.rejects(page.screenshot(options), { code: -32000, message })
  assert.deepEqual(calls.map(([method]) => method), [background, capture, capture, background])
  assert.equal(calls.at(-1)[1], undefined)
})

test('unrelated protocol errors and similar messages never retry', async () => {
  for (const error of [failure(-32603), failure('-32000'), failure(-32000, message + ' now'), new Error(message)]) {
    const { page, calls } = setup(() => { throw error })
    await assert.rejects(page.screenshot(options), e => e === error)
    assert.deepEqual(calls.map(([method]) => method), [background, capture, background])
  }
})

test('full-page and selector captures never retry with stale measured bounds', async () => {
  for (const region of [{ fullPage: true }, { selector: '#target' }]) {
    const { page, calls } = setup(() => { throw failure() })
    page.evaluate = async () => clip
    await assert.rejects(page.screenshot({ ...region, waitForFonts: false }), { code: -32000, message })
    assert.equal(calls.filter(([method]) => method === capture).length, 1)
  }
})

test('a document replacement while waiting for fonts disables retry', async () => {
  const { page, calls } = setup(() => { throw failure() })
  page.evaluate = async () => page._event('Page.lifecycleEvent', { frameId: 'frame', loaderId: 'next', name: 'init' })
  await assert.rejects(page.screenshot(), { code: -32000, message })
  assert.deepEqual(calls.map(([method]) => method), [capture])
})

test('a closed page never gets a second capture or a background command', async () => {
  const { page, calls } = setup((_, target) => {
    target._end()
    throw failure()
  })
  await assert.rejects(page.screenshot(options), { code: -32000, message })
  assert.deepEqual(calls.map(([method]) => method), [background, capture])
})

test('a navigation during the retry delay cannot capture the replacement document', async () => {
  const { page, calls } = setup((_, target) => {
    setTimeout(() => {
      target._event('Page.frameNavigated', { frame: { id: 'frame', loaderId: 'next', url: 'https://example.org/' } })
      target._event('Page.lifecycleEvent', { frameId: 'frame', loaderId: 'next', name: 'init' })
    }, 0)
    throw failure()
  })
  await assert.rejects(page.screenshot(options), { code: -32000, message })
  assert.equal(calls.filter(([method]) => method === capture).length, 1)
})

test('a viewport change invalidates a successful retry in flight', async () => {
  const { page, calls } = setup(async (attempt, target) => {
    if (attempt === 1) throw failure()
    await target.setViewportSize({ width: 600, height: 400 })
    return { data: 'YWJj' }
  })
  await assert.rejects(page.screenshot({ waitForFonts: false }), { code: -32000, message })
  assert.deepEqual(calls.map(([method]) => method), [capture, capture, 'Emulation.setDeviceMetricsOverride'])
})
