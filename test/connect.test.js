import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from '../index.js'

test('connecting over CDP releases owned contexts and leaves the host running', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'feather-host-'))
  const child = spawn(chromium.executablePath(), [
    '--use-mock-keychain', '--password-store=basic',
    '--headless', '--no-first-run', '--disable-background-networking', '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1', '--user-data-dir=' + dir, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] })
  const exited = once(child, 'exit')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const endpoint = await new Promise((resolve, reject) => {
    let logs = ''
    child.stderr.setEncoding('utf8').on('data', chunk => {
      logs = (logs + chunk).slice(-4096)
      const url = logs.match(/DevTools listening on (ws:\/\/[^\s]+)\s/)
      if (url) resolve(new URL(url[1]))
    })
    exited.then(() => reject(new Error(logs)), reject)
    t.signal.addEventListener('abort', () => reject(t.signal.reason), { once: true })
  })
  const host = await chromium.connectOverCDP(endpoint)
  t.after(() => host.close())
  const contexts = () => host.send('Target.getBrowserContexts').then(r => r.browserContextIds.sort())
  const before = await contexts()
  const other = await chromium.connectOverCDP('http://' + endpoint.host)
  t.after(() => other.close())
  const page = await other.newPage()
  await page.setContent('<title>Attached</title>')
  assert.equal(await page.title(), 'Attached')
  assert.ok((await contexts()).includes(page.context().id))
  await other.close()
  assert.equal(other.isConnected(), false)
  assert.equal(page.isClosed(), true)
  assert.deepEqual(await contexts(), before)
  assert.ok(host.isConnected())
})
