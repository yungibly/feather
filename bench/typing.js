// node bench/typing.js --previous /path/to/unpacked/0.3.0
// A real keydown/input/keyup sequence per character on one warm page.
// All launches use the same Chromium executable, sandbox and compositor flags.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium } from '../index.js'

const require = createRequire(import.meta.url)
const { values } = parseArgs({ options: {
  rounds: { type: 'string', default: '3' }, jobs: { type: 'string', default: '12' },
  previous: { type: 'string' }, executable: { type: 'string' },
} })
const rounds = Number(values.rounds)
const jobs = Number(values.jobs)
for (const n of [rounds, jobs]) assert(Number.isSafeInteger(n) && n > 0)
const drivers = { playwright: require('playwright').chromium, feather: chromium }
const read = file => readFileSync(file, 'utf8').trim()
const config = {
  rounds, jobs, warmups: 2, length: 128, node: process.version,
  executable: values.executable ?? chromium.executablePath({ headlessShell: true }),
  playwright: require('playwright/package.json').version, feather: require('../package.json').version,
  sandbox: true, fast: true, platform: process.platform,
}
if (values.previous) {
  const prev = resolve(values.previous)
  drivers.previous = (await import(pathToFileURL(join(prev, 'index.js')))).chromium
  config.previous = JSON.parse(read(join(prev, 'package.json'))).version
}
if (process.platform === 'linux') {
  const group = read('/proc/self/cgroup').match(/^0::(.*)$/m)?.[1]
  if (group) {
    const root = join('/sys/fs/cgroup', group)
    config.limits = { cpuMax: read(join(root, 'cpu.max')), memoryMax: read(join(root, 'memory.max')) }
  }
}
const expected = 'diu'.repeat(config.length)
async function trial(name) {
  const browser = await drivers[name].launch({
    executablePath: config.executable, chromiumSandbox: true, headless: true,
    ...(name === 'playwright' ? { args: ['--disable-frame-rate-limit', '--disable-gpu-vsync', '--disable-gpu-compositing'] } : { fast: true }),
  })
  try {
    config.chromium ??= browser.version()
    assert.equal(browser.version(), config.chromium)
    const page = await browser.newPage({ viewport: { width: 800, height: 450 } })
    await page.setContent(`<input id="field" aria-label="Comment">
      <script>
        for (const [key, letter] of Object.entries({keydown:'d', input:'i', keyup:'u'}))
          field.addEventListener(key, event => window.trace += event.isTrusted ? letter : '!')
      </script>`)
    const samples = []
    for (let i = -config.warmups; i < jobs; i++) {
      const value = ('job ' + (i + 100) + ' ' + 'the quick brown fox jumps over the lazy dog 123 '.repeat(4)).slice(0, config.length)
      await page.evaluate(() => { window.trace = ''; document.querySelector('input').value = '' })
      const start = performance.now()
      await page.type('#field', value)
      const elapsed = performance.now() - start
      const result = await page.evaluate(() => [document.querySelector('input').value, window.trace])
      assert.deepEqual(result, [value, expected])
      if (i >= 0) samples.push(elapsed)
    }
    return { totalMs: samples.reduce((a, b) => a + b, 0), samples }
  } finally { await browser.close() }
}

const order = Object.keys(drivers), samples = []
for (let round = 1; round <= rounds; ++round) {
  const row = { round, order: [...order] }
  for (const key of order) row[key] = await trial(key)
  samples.push(row)
  order.push(order.shift())
}
const median = values => {
  const sorted = values.toSorted((a, b) => a - b)
  return (sorted[Math.floor((values.length - 1) / 2)] + sorted[Math.floor(values.length / 2)]) / 2
}
const medianMsPerJob = Object.fromEntries(order.map(name => [name, median(samples.map(s => s[name].totalMs / jobs))]))
console.log(JSON.stringify({ config, medianMsPerJob, samples }, null, 2))
