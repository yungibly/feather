import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer, text } from 'node:stream/consumers'
import { test } from 'node:test'

async function run(args, input = '') {
  const child = spawn(process.execPath, ['bin/feather.js', ...args], { cwd: join(import.meta.dirname, '..') })
  child.stdin.end(input)
  const [[code], stdout, stderr] = await Promise.all([once(child, 'close'), buffer(child.stdout), text(child.stderr)])
  return { code, stdout, stderr }
}

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'feather-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('binary pipe is local only and returns a PNG directly on stdout', async () => {
  const invalid = await run(['session', '--binary-pipe', '--connect', 'http://127.0.0.1:9999'])
  assert.equal(invalid.code, 1)
  assert.match(invalid.stderr, /--binary-pipe requires a local Chromium launch/)
  const { code, stdout, stderr } = await run(['screenshot', '--binary-pipe', '--html', '-', '-o', '-'], '<h1>Saved</h1>')
  assert.equal(code, 0, stderr)
  assert.equal(stdout.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(stdout.subarray(-8).toString('hex'), '49454e44ae426082')
})

test('batch emits a result per line even when a job fails, supports concurrency and saves files', async t => {
  const path = join(await scratch(t), 'item.png')
  const jobs = [
    JSON.stringify({ id: 'bad', html: 'oops', actions: [{ click: 'a', timeout: 120 }] }),
    '{',
    JSON.stringify({ id: 'good', html: '<input><button>Save</button>', actions: [
      { fill: 'input', value: 'Done' }, { press: 'input', key: 'End' },
      { click: 'button' }, { evaluate: 'document.querySelector("input").value' },
      { screenshot: { path } }, { snapshot: { maxChars: 30 } },
    ] }),
    JSON.stringify({ id: 'last', actions: [{ evaluate: 'document.body.innerHTML' }] }),
  ]
  const { code, stderr, stdout } = await run(['batch', '--jobs', '2'], jobs.join('\n'))
  assert.equal(code, 1, stderr)
  const rows = stdout.toString().trim().split('\n').map(row => JSON.parse(row))
  assert.equal(rows.length, jobs.length)
  const byId = Object.fromEntries(rows.map(row => [row.id, row]))
  assert.match(byId.bad.error, /Action 1.*timed out/)
  assert.equal(byId[2].ok, false)
  assert.deepEqual(byId.good.results.slice(0, 4), [null, null, null, 'Done'])
  assert.equal(byId.good.results[4].bytes, (await readFile(path)).length)
  assert.ok(byId.good.results[5].length <= 30)
  assert.deepEqual(byId.last.results, [''])
})

test('screenshot reads HTML on stdin and writes only PNG bytes to stdout', async () => {
  const { code, stdout, stderr } = await run(
    ['screenshot', '--html', '-', '-o', '-', '--viewport', '320x200', '--wait-for', 'h1'],
    '<h1>Hi</h1>')
  assert.equal(code, 0, stderr)
  assert.equal(stdout.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(stdout.readUInt32BE(16), 320)
  assert.equal(stdout.readUInt32BE(20), 200)
  assert.equal(stdout.subarray(-8, -4).toString(), 'IEND')
})

test('run loads a default export and releases each page', async t => {
  const file = join(await scratch(t), 'case.mjs')
  await writeFile(file, `
    export default async page => {
      const initial = await page.title()
      await page.setContent('<title>Ready</title>')
      return { initial, now: await page.title() }
    }
  `)
  const { code, stdout, stderr } = await run(['run', file, file])
  assert.equal(code, 0, stderr)
  assert.deepEqual(stdout.toString().trim().split('\n').map(line => JSON.parse(line)),
    Array(2).fill({ initial: '', now: 'Ready' }))
})

test('session keeps one page alive across requests and replies before EOF', { timeout: 10000 }, async t => {
  const child = spawn(process.execPath, ['bin/feather.js', 'session'], { cwd: join(import.meta.dirname, '..') })
  t.after(() => child.stdin.end())
  const exit = once(child, 'close')
  const { createInterface } = await import('node:readline')
  const lines = createInterface({ input: child.stdout })
  const request = async command => {
    const response = once(lines, 'line')
    child.stdin.write(JSON.stringify(command) + '\n')
    const [line] = await response
    return JSON.parse(line)
  }
  const first = await request({ html: '<input />', actions: [{ fill: 'input', value: 'remember' }] })
  assert.equal(first.ok, true, first.error)
  const second = await request({ actions: [{ evaluate: 'document.querySelector("input").value' }] })
  assert.deepEqual(second, { id: 2, ok: true, results: ['remember'] })
  child.stdin.end()
  assert.equal((await exit)[0], 0)
})

test('fast sessions render distinct form submissions and respect viewport changes', async t => {
  const dir = await scratch(t)
  const tasks = [0, 1, 2].map(id => ({
    id, viewport: { width: id === 2 ? 400 : 320, height: 200 },
    html: `<form onsubmit="event.preventDefault(); if(event.isTrusted) this.querySelector('output').textContent=this.querySelector('input').value"><input><button>Go</button><output></output></form>`,
    actions: [{ fill: 'input', value: 'Value ' + id }, { click: 'button' },
      { evaluate: 'document.querySelector("output").textContent' },
      { screenshot: { path: join(dir, id + '.png') } }],
  }))
  const input = tasks.map(task => JSON.stringify(task)).join('\n')
  const { code, stdout, stderr } = await run(['session', '--fast'], input)
  assert.equal(code, 0, stderr)
  const rows = stdout.toString().trim().split('\n').map(line => JSON.parse(line))
  assert.equal(rows.length, tasks.length)
  let previous
  for (const [i, row] of rows.entries()) {
    assert.equal(row.id, i)
    assert.equal(row.results[2], 'Value ' + i)
    const image = await readFile(row.results[3].path)
    assert.equal(image.readUInt32BE(16), tasks[i].viewport.width)
    if (previous) assert.ok(!previous.equals(image))
    previous = image
  }
})

test('version and guide do not need a browser', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const version = await run(['--version', '--executable', '/missing'])
  assert.equal(version.code, 0, version.stderr)
  assert.equal(version.stdout.toString().trim(), 'feather ' + pkg.version)
  const guide = await run(['guide', '--executable', '/missing'])
  assert.equal(guide.code, 0, guide.stderr)
  assert.match(guide.stdout.toString(), /feather batch/)
})

test('sweep captures viewport and color scheme combinations from one HTML input', async t => {
  const dir = await scratch(t)
  const { code, stdout, stderr } = await run(['sweep', '--html', '-', '--fast', '--sizes', '320x180,400x200',
    '--themes', 'light,dark', '--wait-for', 'main', '-o', dir], '<main>Screen</main>')
  assert.equal(code, 0, stderr)
  const rows = JSON.parse(stdout)
  assert.deepEqual(rows.map(x => x.path), ['320x180-light', '320x180-dark', '400x200-light', '400x200-dark']
    .map(name => join(dir, name + '.png')))
  for (const { path, width, height, bytes } of rows) {
    const file = await readFile(path)
    assert.equal(file.length, bytes)
    assert.equal(file.readUInt32BE(16), width)
    assert.equal(file.readUInt32BE(20), height)
  }
})

test('warm workers expand local URLs and wait for dynamic content before actions', async t => {
  const { createServer } = await import('node:http')
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end('<title>Loading</title><body><script>setTimeout(() => {document.title="Ready";document.body.id="ready"}, 140)</script>')
  })
  server.listen(0)
  await once(server, 'listening')
  t.after(() => server.close())
  const url = ':' + server.address().port + '/app'
  const actions = [{ waitForURL: url }, { evaluate: 'document.title' }]
  for (const mode of ['batch', 'session']) {
    const { code, stdout, stderr } = await run([mode, '--wait-until', 'domcontentloaded', '--wait-for', '#ready'],
      JSON.stringify({ url, actions }))
    assert.equal(code, 0, stderr + stdout)
    assert.deepEqual(JSON.parse(stdout).results, [null, 'Ready'])
  }
})
