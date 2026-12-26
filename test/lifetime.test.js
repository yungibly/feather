import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { Browser } from '../index.js'

// Hold the first disposal reply so close calls and disconnects race deterministically.
async function fixture() {
  const first = Promise.withResolvers()
  const connection = new EventEmitter()
  let disposals = 0
  connection.send = async (method, params) => {
    switch (method) {
      case 'Target.createBrowserContext': return { browserContextId: 'context' }
      case 'Target.createTarget': return { targetId: 'target' }
      case 'Target.attachToTarget': return { sessionId: 'session' }
      case 'Target.disposeBrowserContext':
        assert.equal(params.browserContextId, 'context')
        if (++disposals === 1) return first.promise
    }
    return {}
  }
  connection.cancel = () => {}
  const browser = new Browser(connection, 'test', false)
  const page = await browser.newPage()
  return { browser, page, context: page.context(), connection, first, disposals: () => disposals }
}

test('a failed context disposal stays tracked and allows one shared retry', async () => {
  const { browser, page, context, first, disposals } = await fixture()
  const closing = page.close()
  assert.equal(context.close(), closing)
  first.reject(new Error('Temporary failure'))
  await assert.rejects(closing, /Temporary failure/)
  assert.deepEqual(browser.contexts(), [context])
  assert.deepEqual(context.pages(), [page])
  assert.equal(page.isClosed(), false)

  const retry = context.close()
  assert.equal(page.close(), retry)
  await retry
  assert.equal(page.isClosed(), true)
  assert.deepEqual(browser.contexts(), [])
  await context.close()
  assert.equal(disposals(), 2)
})

test('disconnect ends a context even if its in-flight disposal fails', async () => {
  const { browser, page, context, connection, first, disposals } = await fixture()
  const closing = context.close()
  const error = new Error('Browser disconnected')
  connection.error = error
  first.reject(error)
  connection.emit('disconnect', error)
  const afterDisconnect = page.close()
  await assert.rejects(closing, error)
  await afterDisconnect
  assert.equal(browser.isConnected(), false)
  assert.equal(page.signal.reason, error)
  assert.deepEqual(browser.contexts(), [])
  await context.close()
  assert.equal(disposals(), 1)
})
