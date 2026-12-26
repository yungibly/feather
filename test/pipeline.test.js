import assert from 'node:assert/strict'
import { EventEmitter, on, once } from 'node:events'
import { createServer } from 'node:http'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { test } from 'node:test'
import { Browser, chromium } from '../index.js'

// Delay a renderer or fail one CDP call without racing real processes.
function mockBrowser(command) {
  const connection = new EventEmitter(), live = new Set()
  let attempts = 0, serial = 0
  connection.cancel = () => {}
  connection.send = async (method, params) => {
    if (method === command && ++attempts === 1) throw new Error('Transient failure')
    if (method === 'Target.createBrowserContext') {
      const browserContextId = String(++serial)
      live.add(browserContextId)
      return { browserContextId }
    }
    if (method === 'Target.createTarget') return { targetId: params.browserContextId }
    if (method === 'Target.attachToTarget') return { sessionId: params.targetId }
    if (method === 'Target.disposeBrowserContext') live.delete(params.browserContextId)
    return {}
  }
  return { browser: new Browser(connection, 'test', false), connection, live, attempts: () => attempts }
}

test('touch waits for viewport setup and a visible override without granting user activation', async () => {
  const { browser, connection, live } = mockBrowser()
  const send = connection.send, metrics = Promise.withResolvers()
  let attempts = 0, visible = true
  connection.send = (method, params) => {
    if (method === 'Emulation.setDeviceMetricsOverride') return metrics.promise
    if (method === 'Emulation.setTouchEmulationEnabled') attempts++
    if (method === 'Runtime.evaluate') {
      assert.equal(params.userGesture, undefined)
      return { result: { value: visible && attempts > 1 } }
    }
    return send(method, params)
  }
  const pending = browser.newPage({ isMobile: true })
  await nextTurn()
  assert.equal(attempts, 0)
  metrics.resolve({})
  const page = await pending
  assert.equal(attempts, 2)
  await page.close()
  visible = false
  await assert.rejects(browser.newPage({ hasTouch: true }), /touch emulation/)
  assert.equal(attempts, 5)
  assert.equal(live.size, 0)
})

test('an individual page can retry a failed close without disposing its context', async () => {
  const { browser, attempts } = mockBrowser('Target.closeTarget')
  const context = await browser.newContext()
  const page = await context.newPage()
  const closing = page.close()
  assert.equal(page.close(), closing)
  await assert.rejects(closing, /Transient failure/)
  assert.deepEqual(context.pages(), [page])
  assert.equal(page.isClosed(), false)
  await Promise.all([page.close(), page.close()])
  assert.equal(attempts(), 2)
  assert.equal(page.isClosed(), true)
  assert.deepEqual(context.pages(), [])
  assert.deepEqual(browser.contexts(), [context])
  await context.close()
})

test('a later clear retries a failed spare disposal and leaves the active context alone', async () => {
  const { browser, attempts, live } = mockBrowser('Target.disposeBrowserContext')
  const page = await browser.newPage({ prefetch: true })
  await nextTurn() // start the scheduled spare on the mock connection
  await assert.rejects(browser.clearPrefetch(), /Transient failure/)
  assert.equal(live.size, 2)
  assert.deepEqual(browser.contexts(), [page.context()])
  await Promise.all([browser.clearPrefetch(), browser.clearPrefetch()])
  assert.equal(attempts(), 2)
  assert.deepEqual([...live], [page.context().id])
  await page.close()
  assert.equal(live.size, 0)
})

test('one spare can start during a pending handoff and be cleared independently', async () => {
  const { browser, connection, live } = mockBrowser()
  const hold = Promise.withResolvers(), send = connection.send
  connection.send = (method, params, id) =>
    method === 'Page.enable' && id === '2' ? hold.promise : send(method, params, id)
  const first = await browser.newPage({ prefetch: true })
  await nextTurn()
  await first.close()
  assert.deepEqual([...live], ['2'])
  const active = browser.newPage({ prefetch: true })
  await nextTurn()
  assert.deepEqual([...live], ['2', '3'])
  assert.deepEqual(browser.contexts(), [])
  await browser.clearPrefetch()
  assert.deepEqual([...live], ['2'])
  hold.resolve({})
  const page = await active
  assert.equal(page.context().id, '2')
  await page.close()
  await nextTurn()
  assert.equal(live.size, 0)
})

test('a failed handoff releases only its unclaimed successor', async () => {
  for (const claimed of [false, true]) {
    const { browser, connection, live } = mockBrowser()
    const hold = Promise.withResolvers(), send = connection.send
    connection.send = (method, params, id) => {
      if (id === '2' && method === 'Page.enable') return hold.promise
      if (id === '2' && method === 'Emulation.setTimezoneOverride') return Promise.reject(new Error('Failed setup'))
      return send(method, params, id)
    }
    const options = { prefetch: true, timezoneId: 'Europe/Paris' }
    const first = await browser.newPage(options)
    await nextTurn()
    await first.close()
    const pending = browser.newPage(options)
    await nextTurn()
    assert.deepEqual([...live], ['2', '3'])
    const other = claimed && await browser.newPage(options)
    await nextTurn()
    hold.resolve({})
    await assert.rejects(pending, /Failed setup/)
    assert.deepEqual([...live], claimed ? ['3', '4'] : [])
    await browser.clearPrefetch()
    if (other) {
      assert.equal(other.isClosed(), false)
      await other.close()
    }
    assert.equal(live.size, 0)
  }
})

test('clear retries a hidden disposal if spare initialization fails while draining', async () => {
  const { browser, connection, live, attempts } = mockBrowser('Target.disposeBrowserContext')
  const hold = Promise.withResolvers(), send = connection.send
  connection.send = (method, params, id) =>
    method === 'Page.enable' && id === '2' ? hold.promise : send(method, params, id)
  const first = await browser.newPage({ prefetch: true })
  await nextTurn()
  const draining = browser.clearPrefetch()
  hold.reject(new Error('Failed setup'))
  await draining
  assert.equal(attempts(), 2)
  assert.deepEqual([...live], [first.context().id])
  await first.close()
})

// A spare must take the new settings before any request leaves the next job.
test('prefetch replaces and clears headers, media and relative URL defaults before handoff', async t => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html')
    res.end([req.url, req.headers['x-first'] ?? '-', req.headers['x-second'] ?? '-'].join(' '))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const url = 'http://127.0.0.1:' + server.address().port
  const browser = await chromium.launch({ headlessShell: process.env.FEATHER_TEST_SHELL === '1' })
  t.after(() => browser.close())
  const dark = () => matchMedia('(prefers-color-scheme: dark)').matches
  const defaultDark = await browser.withPage(page => page.evaluate(dark))
  const setup = [
    { baseURL: url + '/a/', colorScheme: 'dark', extraHTTPHeaders: { 'x-first': 'one' } },
    { baseURL: url + '/b/', colorScheme: 'light', extraHTTPHeaders: { 'x-second': 'two' } },
    {},
  ]
  const expected = ['/a/item one -', '/b/item - two', '/no-base - -']
  let nextId
  for (const [i, options] of setup.entries()) {
    const page = await browser.newPage({ ...options, prefetch: true })
    if (nextId) assert.equal(page.context().id, nextId)
    // Observe the next speculative page independently of the current job's pages.
    for await (const [name, data] of on(browser, 'cdp', { signal: AbortSignal.timeout(5000) })) {
      if (name !== 'Target.attachedToTarget') continue
      nextId = data.targetInfo.browserContextId
      assert.notEqual(page.context().id, nextId)
      break
    }
    const second = await page.context().newPage()
    await Promise.all([page, second].map(async p => {
      if (!options.baseURL) await assert.rejects(p.goto('item'), /Invalid URL/)
      await p.goto(options.baseURL ? 'item' : url + '/no-base')
      assert.equal(await p.innerText('body'), expected[i])
      assert.equal(await p.evaluate(dark), [true, false, defaultDark][i])
    }))
    await page.close()
    assert.equal(second.isClosed(), true)
    assert.deepEqual(browser.contexts(), [])
  }
  await browser.clearPrefetch()
  assert.deepEqual((await browser.send('Target.getBrowserContexts')).browserContextIds, [])
})

test('prefetch matches fresh pages through device, touch and locale changes', async t => {
  const inspect = () => [
    navigator.userAgent, navigator.language, navigator.maxTouchPoints, devicePixelRatio,
    matchMedia('(pointer: fine)').matches, matchMedia('(hover: hover)').matches,
    Intl.NumberFormat().resolvedOptions().locale, Intl.DateTimeFormat().resolvedOptions().timeZone,
  ]
  const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>body{background:#367}@media (pointer:coarse){body{background:#ea4}}</style>
    <script>window.first=(${inspect})()</script>`
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'x-ua': req.headers['user-agent'],
      'x-language': req.headers['accept-language'] || '' })
    res.end(html)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const url = 'http://127.0.0.1:' + server.address().port
  const browser = await chromium.launch({ headlessShell: process.env.FEATHER_TEST_SHELL === '1' })
  t.after(() => browser.close())
  const viewport = { width: 320, height: 240 }
  const profiles = [
    { isMobile: true, deviceScaleFactor: 2, userAgent: 'Mobile/1', locale: 'fr-FR', timezoneId: 'Europe/Paris' },
    {},
    { hasTouch: true, deviceScaleFactor: 1.5, userAgent: 'Tablet/2' },
    { isMobile: true, hasTouch: false, locale: 'de-DE', timezoneId: 'Asia/Tokyo' },
    {},
  ]
  async function sample(page) {
    const blank = await page.evaluate(inspect)
    await page.setContent(html)
    const first = await page.evaluate('window.first')
    const png = await page.screenshot()
    const response = await page.goto(url)
    const headers = Object.fromEntries(Object.entries(response.headers()).map(([k, v]) => [k.toLowerCase(), v]))
    const nav = await page.evaluate('window.first')
    return { blank, first, png, nav, ua: headers['x-ua'], language: headers['x-language'] }
  }
  let nextId
  for (const profile of profiles) {
    const options = { viewport, ...profile }
    const reference = await browser.withPage(sample, options)
    await browser.withPage(async page => {
      if (nextId) assert.equal(page.context().id, nextId)
      for await (const [event, data] of on(browser, 'cdp', { signal: AbortSignal.timeout(5000) })) {
        if (event !== 'Target.attachedToTarget') continue
        nextId = data.targetInfo.browserContextId
        break
      }
      const actual = await sample(page)
      assert.deepEqual(actual, reference)
      if (profile.hasTouch ?? profile.isMobile) {
        for (const state of [actual.blank, actual.first, actual.nav]) assert(state[2] > 0)
      }
      assert.equal(actual.ua, actual.nav[0])
      assert.equal(actual.nav[3], profile.deviceScaleFactor ?? 1)
      if (profile.locale) assert.equal(actual.nav[1], profile.locale)
      if (profile.timezoneId) assert.equal(actual.nav[7], profile.timezoneId)
      const second = await page.context().newPage()
      assert.deepEqual(await second.evaluate(inspect), reference.blank)
    }, { ...options, prefetch: true })
  }
  await browser.clearPrefetch()
  assert.deepEqual((await browser.send('Target.getBrowserContexts')).browserContextIds, [])
})
