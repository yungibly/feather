import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'

function start(args) {
  return spawn(process.execPath, args, { cwd: join(import.meta.dirname, '..') })
}

test('invalid action lists do not navigate or partially update the live session', async () => {
  const child = start(['bin/feather.js', 'session', '--fast'])
  const commands = [
    { html: '<title>before</title>', actions: [{ evaluate: 'document.title' }] },
    { html: '<title>wrong</title>', actions: [{ evaluate: '1' }, null] },
    { actions: [{ evaluate: 'document.title = "wrong"' }, { screenshot: {} }] },
    { actions: [{ click: 'body', evaluate: '1' }] },
    { actions: [{ fill: 'input', value: 42 }] },
    { actions: [{ evaluate: 'document.title' }, { evaluate: '9007199254740993n' }] },
  ]
  child.stdin.end(commands.map(c => JSON.stringify(c)).join('\n'))
  const [[code], stdout, stderr] = await Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)])
  assert.equal(code, 1, stderr)
  const rows = stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(rows.length, commands.length)
  assert.match(rows[1].error, /Action 2: Expected an action object/)
  assert.match(rows[2].error, /Action 2: screenshot needs an output path/)
  assert.match(rows[3].error, /Action 1: Specify only one action/)
  assert.match(rows[4].error, /Action 1: fill needs a string value/)
  assert.deepEqual(rows[5].results, ['before', '9007199254740993'])
})

test('bounded workers stream split UTF-8 and slow output while one request stays pending', async () => {
  // Isolate transport behavior from browser timing. Keep the first job pending
  // until all other pages are released, then check the concurrency limit.
  const child = start(['--input-type=module', '-e', `
    import { stream } from './bin/batch.js'
    const wait = Promise.withResolvers()
    let active = 0, peak = 0, released = 0
    const browser = { async withPage(fn) {
      peak = Math.max(peak, ++active)
      const result = await fn({ evaluate: async value => {
        if (value === 'hold') await wait.promise
        return value
      } })
      active--
      if (++released === 500) wait.resolve()
      return result
    } }
    await stream(browser, {}, 12, false)
    console.error(JSON.stringify({active, peak, released}))
  `])
  const exit = once(child, 'close')
  const values = ['hold', ...Array.from({ length: 500 }, (_, i) => i + '🌕'.repeat(500))]
  const input = Buffer.from(values.map(evaluate => JSON.stringify({ actions: [{ evaluate }] })).join('\r\n\n'))
  const split = input.indexOf('🌕') + 2
  child.stdin.write(input.subarray(0, split))
  await sleep(20)
  child.stdin.end(input.subarray(split))
  await sleep(80)
  const [stdout, stderr, [code]] = await Promise.all([text(child.stdout), text(child.stderr), exit])
  assert.equal(code, 0, stderr)
  const { active, peak, released } = JSON.parse(stderr)
  assert.equal(active, 0)
  assert.ok(peak > 1 && peak <= 12)
  assert.equal(released, values.length)
  const rows = stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.notEqual(rows[0].id, 1)
  assert.deepEqual(rows.sort((a, b) => a.id - b.id).map(row => row.results[0]), values)
})
