// PLAYWRIGHT_BROWSERS_PATH=/path/to/cache node bench/fastshot.js --fastshot /path/to/fastshot --rounds 3
// Fastshot needs its own npm ci. This benchmark uses pngjs to verify every image.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs, promisify } from 'node:util'
import { chromium } from '../index.js'

const { values } = parseArgs({ options: { fastshot: { type: 'string' }, rounds: { type: 'string' } } })
const rounds = Number(values.rounds ?? 3)
assert(Number.isSafeInteger(rounds) && rounds > 0, 'Expected positive --rounds')
assert(values.fastshot, 'Pass --fastshot /path/to/fastshot')
const shot = resolve(values.fastshot)
const feather = resolve(import.meta.dirname, '..')
// Both CLIs run in a temporary directory. Resolve relative browser paths here.
const executable = resolve(chromium.executablePath({ headlessShell: true }))
const { PNG } = createRequire(import.meta.url)('pngjs')
const read = path => readFileSync(path, 'utf8')
const version = dir => JSON.parse(read(join(dir, 'package.json'))).version
const exec = promisify(execFile)
const group = existsSync('/proc/self/cgroup') && read('/proc/self/cgroup').match(/^0::(.*)$/m)?.[1]
const limit = file => {
  const path = group && join('/sys/fs/cgroup', group, file)
  return path && existsSync(path) ? read(path).trim() : null
}
const config = {
  rounds, node: process.version,
  playwrightCore: version(join(shot, 'node_modules/playwright-core')),
  chromium: (await exec(executable, ['--version'])).stdout.trim(), executable,
  sizes: ['1440x900', '820x1180'], themes: ['light', 'dark'], dpr: 1,
  cpuMax: limit('cpu.max'), memoryMax: limit('memory.max'),
  timing: 'CLI launch through exit. Verification is outside that interval.',
  feather: {
    version: version(feather), mode: 'sweep --shell --fast, fresh process, one page per command',
  },
  fastshot: {
    version: version(shot), mode: 'Default matrix or in-place --do, plus report and sheet in all cases',
    warm: 'Daemon with browser ready', cold: 'SHOT_DAEMON=off',
  },
}
const colors = { f2efe8: 'light', '0b2433': 'dark' }
const html = read(join(feather, 'examples/weather.html')).replace('</style>', `
  @media (prefers-color-scheme: dark) {
    body { background: #0b2433; color: #f2efe8 }
    nav { border-color: #f2efe8 }
  }
</style>`)
let loads = 0
const server = createServer((req, res) => {
  if (req.url !== '/') return res.writeHead(204).end()
  ++loads
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(html)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const url = 'http://127.0.0.1:' + server.address().port + '/'
const cwd = mkdtempSync(join(tmpdir(), 'feather-vs-shot-'))
const out = join(cwd, 'feather')
const environment = { ...process.env, FEATHER_CHROMIUM_SHELL: executable }
for (const key of Object.keys(environment)) if (key.startsWith('SHOT_')) delete environment[key]
const shotEnv = { ...environment, SHOT_DIR: join(cwd, 'daemon'), SHOT_BROWSER: executable,
  NODE_PATH: join(shot, 'node_modules') }
const run = (args, env = shotEnv) => exec(process.execPath, args, { cwd, env, timeout: 115000 })
const shotBin = join(shot, 'bin/shot')
const status = async () => (await run([shotBin, '--status'])).stdout.split('\n')[0]
// Fastshot's named tablet size defaults to 2x, even when written as 820x1180.
const matrix = [shotBin, url, '-s', '1440x900@1,820x1180@1', '-t', 'light,dark']
// Its documented --do alternative switches in place, like Feather's sweep.
const inPlace = [shotBin, url, '-s', '1440x900@1', '--do', `
  for (const [width, height] of [[1440, 900], [820, 1180]]) {
    page.setViewportSize({ width, height })
    for (const colorScheme of ['light', 'dark']) {
      page.emulateMedia({ colorScheme })
      shot(width + '-' + colorScheme)
    }
  }`]
const sweep = [join(feather, 'bin/feather.js'), 'sweep', url, '--sizes', config.sizes.join(','),
  '--themes', config.themes.join(','), '--shell', '--fast', '-o', out]
const cases = {
  feather: [sweep, environment, 1],
  fastshotWarm: [matrix, shotEnv, 4],
  fastshotWarmInPlace: [inPlace, shotEnv, 1],
  fastshotCold: [matrix, { ...shotEnv, SHOT_DAEMON: 'off' }, 4],
  fastshotColdInPlace: [inPlace, { ...shotEnv, SHOT_DAEMON: 'off' }, 1],
}

const reference = new Map()
function verify(dir, driver) {
  const keys = []
  let bytes = 0
  let differentPixels = 0
  for (const name of readdirSync(dir)) {
    if (name === 'sheet.png' || !name.endsWith('.png')) continue
    const png = readFileSync(join(dir, name))
    const { width, height, data } = PNG.sync.read(png)
    const theme = colors[data.toString('hex', 0, 3)]
    assert(theme, 'Unexpected theme in ' + name)
    const center = (Math.floor(height / 3) * width + width / 2) * 4
    assert(!data.subarray(0, 3).equals(data.subarray(center, center + 3)), 'Missing weather card in ' + name)
    const key = `${width}x${height}-${theme}`
    if (driver === 'feather') assert.equal(name, key + '.png')
    else assert(name.endsWith('-' + theme + '.png'), 'Unexpected theme label in ' + name)
    keys.push(key)
    const pixels = new Uint32Array(data.buffer, data.byteOffset, data.length / 4)
    const original = reference.get(key)
    if (!original) reference.set(key, pixels)
    else {
      for (let i = 0; i < pixels.length; i++) if (pixels[i] !== original[i]) differentPixels++
      assert.equal(differentPixels, 0, `${driver} ${name} has pixels that differ from Fastshot`)
    }
    bytes += png.length
  }
  assert.deepEqual(keys.sort(), config.sizes.flatMap(s => config.themes.map(t => s + '-' + t)).sort())
  return { pngBytes: bytes, differentPixelsVsFastshot: differentPixels }
}

async function trial(name) {
  const [args, env, expectedLoads] = cases[name]
  const own = name === 'feather'
  if (own) rmSync(out, { recursive: true, force: true })
  loads = 0
  const t = performance.now()
  await run(args, env)
  const ms = Math.round(performance.now() - t)
  assert.equal(loads, expectedLoads, 'Unexpected document requests in ' + name)
  const dir = own ? out : join(cwd, '.shot')
  if (!own) assert(existsSync(join(dir, 'sheet.png')))
  return { ms, loads, ...verify(dir, name) }
}

const samples = []
try {
  // First default invocation runs locally and schedules the daemon. Exclude
  // startup, and verify that all subsequent daemon calls had a browser ready.
  const startup = await trial('fastshotWarm')
  let ready
  for (let i = 0; i < 25; ++i) {
    ready = await status()
    if (/\b[1-9]\d* browsers? ready now/.test(ready)) break
    await sleep(500)
  }
  assert.match(ready, /\b[1-9]\d* browsers? ready now/)
  const order = Object.keys(cases)
  for (let i = 1; i <= rounds; ++i) {
    const round = {}
    for (const name of order) {
      round[name] = await trial(name)
      console.error(`[${i}/${rounds}] ${name}  ${round[name].ms} ms`)
    }
    order.push(order.shift())
    samples.push(round)
  }
  const final = await status()
  const warmCalls = Number(final.match(/(\d+) found a browser ready/)?.[1])
  assert.equal(warmCalls, rounds * 2, final)
  const medianMs = {}
  for (const name of Object.keys(cases)) {
    const times = samples.map(row => row[name].ms).sort((a, b) => a - b)
    medianMs[name] = (times[Math.floor(rounds / 2)] + times[Math.floor((rounds - 1) / 2)]) / 2
  }
  console.log(JSON.stringify({ config, startup, warmCalls, medianMs, samples }, null, 2))
} finally {
  server.close()
  await run([shotBin, '--stop'])
  const log = join(shotEnv.SHOT_DIR, 'daemon.log')
  if (existsSync(log)) {
    const stopped = /\] gone$/m
    for (let i = 0; i < 100 && !stopped.test(read(log)); ++i) await sleep(50)
    assert.match(read(log), stopped, 'Fastshot daemon still shutting down in ' + cwd)
  }
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5 })
}
