import assert from 'node:assert/strict'
import { on, once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { chromium } from '../index.js'

// A fresh context can be prepared using the preceding job's defaults. It
// must take the new settings before any request can leave the next job.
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
