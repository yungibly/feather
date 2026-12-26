import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test } from 'node:test'

async function run(commands, mode = 'session', exitCode = 0) {
  const child = spawn(process.execPath, ['bin/feather.js', mode, '--fast'], { cwd: join(import.meta.dirname, '..') })
  child.stdin.end(commands.map(command => JSON.stringify(command)).join('\n'))
  const [[code], out, err] = await Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)])
  assert.equal(code, exitCode, err + out)
  const rows = out.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(rows.length, commands.length)
  return rows
}

test('batch drives controls and reads several DOM values in one inspection', async () => {
  const [row] = await run([{
    html: `<input id="q"><input id="flag" type="checkbox">
      <select><option>A</option><option value="b">Bee</option></select>
      <button ondblclick="this.textContent='twice'">Go</button>
      <div hidden>hidden</div><div>second</div>`,
    actions: [
      { focus: '#q' }, { type: '#q', value: 'abc' }, { inputValue: '#q' },
      { hover: '#flag' }, { check: '#flag' }, { isChecked: '#flag' },
      { selectOption: 'select', value: { label: 'Bee' } }, { getAttribute: '#q', name: 'id' },
      { dblclick: 'button' }, { textContent: 'button' },
      { inspect: ['#q', '#flag', 'select', 'div', '#missing'] },
      { uncheck: '#flag' }, { isChecked: '#flag' }, { isVisible: '#missing' },
    ],
  }], 'batch')
  assert.deepEqual(row.results.slice(0, 10), [null, null, 'abc', null, null, true, ['b'], 'q', null, 'twice'])
  assert.deepEqual(row.results[10], [
    { count: 1, text: '', visible: true, value: 'abc', disabled: false },
    { count: 1, text: '', visible: true, value: 'on', checked: true, disabled: false },
    { count: 1, text: 'ABee', visible: true, value: 'b', disabled: false },
    { count: 2, text: 'hidden', visible: false }, { count: 0 },
  ])
  assert.deepEqual(row.results.slice(11), [null, false, false])
  assert.ok(!('diagnostics' in row))
})

test('session validates all new actions before any state changes', async () => {
  const bad = [{ inspect: [] }, { inspect: ['h1', 4] }, { type: 'input' }, { type: 'input', value: 't', delay: -1 },
    { selectOption: 'select', value: [{ index: -1 }] }, { getAttribute: 'a' },
    { hover: '' }, { check: '  ' }, { type: '\t', value: 'x' }, { press: 'input', key: '' },
    { snapshot: { maxChars: 0 } }, { waitFor: 'main', state: 'on' }, { waitForURL: ':5173', waitUntil: 'later' }]
  const [initial, ...rows] = await run([
    { html: '<h1>initial</h1><input>', actions: [{ innerText: 'h1' }] },
    ...bad.map(step => ({ actions: [{ evaluate: 'document.body.innerHTML = ""' }, step] })),
    { diagnostics: 'yes', actions: [{ evaluate: 'document.body.innerHTML = ""' }] },
    { actions: [{ innerText: 'h1', timeout: 500 }, { press: 'input', key: ' ' }, { inputValue: 'input' }] },
  ], 'session', 1)
  for (const row of rows.slice(0, -2)) assert.match(row.error, /^Action 2:/)
  assert.match(rows.at(-2).error, /boolean diagnostics/)
  assert.deepEqual(rows.at(-1).results, [...initial.results, null, ' '])
})

test('diagnostics are bounded and scoped to one command, including failed actions', async t => {
  const server = createServer((req, res) => {
    if (req.url === '/missing') return res.writeHead(404).end('missing')
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(`<link rel="icon" href="data:,"><img src="/missing"><script>
      for (let i=0; i<25; i++) console.log(i, 'x'.repeat(800))
      throw new Error('app broke')
    </script>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const url = 'http://127.0.0.1:' + server.address().port + '/'
  const rows = await run([
    { url, diagnostics: true, actions: [{ evaluate: 'document.readyState' }] },
    { actions: [{ evaluate: 'console.log("earlier")' }] },
    { diagnostics: true, actions: [{ evaluate: 'console.warn("current")' }, { click: '#missing', timeout: 100 }] },
    { diagnostics: true, actions: [{ evaluate: '42' }] },
  ], 'session', 1)
  const info = rows[0].diagnostics
  assert.equal(info.status, 200)
  assert.equal(info.url, url)
  assert.equal(info.console.length, 20)
  assert.equal(info.console[0].text.length, 512)
  assert.equal(info.omitted, 5)
  assert.match(info.pageErrors[0], /app broke/)
  assert.deepEqual(info.failedRequests, [{ url: url + 'missing', status: 404 }])
  assert.ok(!('diagnostics' in rows[1]))
  assert.match(rows[2].error, /^Action 2:/)
  assert.deepEqual(rows[2].diagnostics.console, [{ type: 'warning', text: 'current' }])
  assert.equal(rows[2].diagnostics.url, url)
  assert.deepEqual(rows[3].diagnostics.console, [])
  assert.deepEqual(rows[3].diagnostics.pageErrors, [])
  assert.deepEqual(rows[3].diagnostics.failedRequests, [])
})
