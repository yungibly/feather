import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { chromium, TimeoutError } from '../index.js'

let baseURL, browser
const server = createServer((req, res) => {
  if (req.url === '/redirect') return res.writeHead(302, { location: '/home' }).end()
  if (req.url === '/pending') return
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('X-Request-Tag', req.headers['x-tag'] || 'empty')
  if (req.url === '/missing') res.statusCode = 404
  const slow = req.url === '/slow' ? '<img src="/pending">' : ''
  res.end(`<!doctype html><title>Feather</title>${slow}<a href="/next">Go</a><h1>${req.url}</h1>`)
})
before(async () => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseURL = 'http://127.0.0.1:' + server.address().port
  browser = await chromium.launch()
})
after(async () => {
  server.close()
  server.closeAllConnections()
  await browser?.close()
})

test('uses real Chromium and preserves navigation status, redirects, URLs and headers', async () => {
  assert.match(browser.version(), /^\d+\./)
  assert.equal((await browser.send('Browser.getVersion')).product.split('/').pop(), browser.version())
  await browser.withPage(async page => {
    const response = await page.goto('/redirect')
    assert.equal(response.status(), 200)
    assert.equal(response.ok(), true)
    assert.equal(response.url(), baseURL + '/home')
    assert.equal(page.url(), response.url())
    assert.ok(Object.values(response.headers()).includes('custom'))
    assert.equal(await page.title(), 'Feather')
    assert.match(await page.content(), /^<!DOCTYPE html>/i)
    const reload = await page.reload()
    assert.equal(reload.status(), 200)
    await Promise.all([page.waitForURL(/\/next$/), page.click('a')])
    assert.equal(await page.textContent('h1'), '/next')
    assert.equal(await page.goto('/next#hash'), null)
    await page.waitForURL(url => url.hash === '#hash')
    const missing = await page.goto('/missing')
    assert.equal(missing.status(), 404)
    assert.equal(missing.ok(), false)
  }, { baseURL, extraHTTPHeaders: { 'x-tag': 'custom' } })
})

test('waits follow the current document and have finite deadlines', async () => {
  await browser.withPage(async page => {
    await page.goto('/home')
    await page.goto('/slow', { waitUntil: 'domcontentloaded' })
    await assert.rejects(page.waitForLoadState('load', { timeout: 70 }), TimeoutError)
    await page.goto('/home', { waitUntil: 'commit' })
    await page.waitForLoadState()
    await page.setContent('<h1>A</h1>', { waitUntil: 'commit' })
    await page.setContent('<h1>B</h1>')
    assert.equal(await page.textContent('h1'), 'B')
    await assert.rejects(page.goto('/pending', { timeout: 80 }), TimeoutError)
  }, { baseURL, timeout: 2000 })
})

test('a context shares storage internally and isolates concurrent jobs', async t => {
  const ctx = await browser.newContext({ baseURL })
  t.after(() => ctx.close())
  const [a, b, c] = await Promise.all([ctx.newPage(), ctx.newPage(), browser.newPage({ baseURL })])
  t.after(() => c.close())
  assert.equal(ctx.pages().length, 2)
  await Promise.all([a.goto('/one'), b.goto('/two'), c.goto('/three')])
  await ctx.addCookies([{ url: baseURL, name: 'token', value: 'one' }])
  await a.evaluate(() => localStorage.setItem('hello', 'there'))
  const state = () => [document.cookie, localStorage.getItem('hello')]
  assert.deepEqual(await b.evaluate(state), ['token=one', 'there'])
  assert.deepEqual(await c.evaluate(state), ['', null])
  assert.equal((await ctx.cookies())[0].name, 'token')
  await ctx.clearCookies()
  assert.equal((await ctx.cookies()).length, 0)
  await a.close()
  assert.deepEqual(ctx.pages(), [b])
  await ctx.close()
  assert.ok(b.isClosed())
  assert.equal(c.isClosed(), false)
})

test('large Unicode messages, serializable arguments, promise results and exceptions', async () => {
  await browser.withPage(async page => {
    const long = '🍃漢字\0é'.repeat(90000)
    const arg = JSON.parse('{"__proto__":{"a":1}}')
    assert.deepEqual(await page.evaluate(async (a, b) => [a, b], long, arg), [long, arg])
    for (const special of [undefined, null, 0, -0, Infinity, NaN, 45n])
      assert.equal(await page.evaluate(v => v, special), special)
    await assert.rejects(page.evaluate(() => { throw new Error('Test error') }), /Test error/)
    await assert.rejects(page.send('Page.notACommand'), /Page.notACommand/)
    assert.equal(await page.evaluate('6 * 7'), 42)
  })
})

test('viewport, init script, browser events, compact snapshot and low-level protocol', async () => {
  await browser.withPage(async page => {
    const messages = []
    page.on('console', msg => messages.push([msg.type(), msg.text()]))
    await page.addInitScript(value => { window.flag = value }, 'hello')
    await page.goto(baseURL)
    assert.deepEqual(await page.evaluate(() => [
      window.flag, innerWidth, innerHeight, devicePixelRatio, matchMedia('(prefers-color-scheme: dark)').matches,
      navigator.userAgent, navigator.language, Intl.DateTimeFormat().resolvedOptions().timeZone,
    ]), ['hello', 480, 600, 2, true, 'FeatherTest', 'fr-FR', 'Europe/Paris'])
    await page.setViewportSize({ width: 512, height: 384 })
    assert.deepEqual(page.viewportSize(), { width: 512, height: 384 })
    assert.equal((await page.send('Page.getLayoutMetrics')).cssLayoutViewport.clientWidth, 512)
    await page.evaluate(() => console.info('hello', 42))
    assert.deepEqual(messages.at(-1), ['info', 'hello 42'])
    const raised = once(page, 'pageerror')
    await page.evaluate(() => { setTimeout(() => { throw new Error('in the page') }, 5) })
    assert.match((await raised)[0].message, /in the page/)
    assert.equal(await page.evaluate(() => confirm('No handler')), false)
    page.once('dialog', dialog => dialog.accept('yes'))
    assert.equal(await page.evaluate(() => prompt('OK?')), 'yes')
    assert.match(await page.snapshot(), /link "Go"/)
    const short = await page.snapshot({ maxChars: 20 })
    assert.equal(short.length, 20)
    assert.ok(short.endsWith('…'))
  }, { viewport: { width: 480, height: 600 }, deviceScaleFactor: 2, colorScheme: 'dark',
    userAgent: 'FeatherTest', locale: 'fr-FR', timezoneId: 'Europe/Paris' })
})

test('closing a page rejects outstanding calls and releases the context, even on script failure', async () => {
  const page = await browser.newPage()
  const evalClosed = assert.rejects(page.evaluate(() => new Promise(() => {})), /closed|target|context/i)
  const waitClosed = assert.rejects(page.waitForURL(baseURL, { timeout: 0 }), /closed/i)
  await Promise.all([page.close(), page.close(), evalClosed, waitClosed])
  assert.ok(page.signal.aborted)
  await assert.rejects(page.title(), /closed/i)
  await assert.rejects(browser.withPage(() => { throw new Error('failed job') }), /failed job/)
  await assert.rejects(browser.newPage({ viewport: { width: 0, height: 500 } }), /Viewport/)
  assert.equal(browser.contexts().length, 0)
})

test('a failed launch reports an actionable error, with no fallback to another browser', async () => {
  await assert.rejects(chromium.launch({ executablePath: '/no/such/feather-chromium' }), /ENOENT/)
  await assert.rejects(chromium.launch({ args: ['--user-data-dir=existing'] }), /profile/)
})
