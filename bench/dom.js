// node bench/dom.js --previous /path/to/unpacked/0.4.0
// Add --reads-only --rounds 6 --jobs 240 for the longer read-only repeat.
// One warm page per driver and round. Time only the named operations, verify
// every result and rotate the browser launch order. All drivers use defaults
// for polling, the same Chromium executable and the same compositor flags.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium } from '../index.js'

const require = createRequire(import.meta.url)
const { values } = parseArgs({ options: {
  rounds: { type: 'string', default: '3' }, jobs: { type: 'string', default: '40' },
  previous: { type: 'string' }, executable: { type: 'string' }, 'reads-only': { type: 'boolean' },
} })
const rounds = Number(values.rounds), jobs = Number(values.jobs)
for (const n of [rounds, jobs]) assert(Number.isSafeInteger(n) && n > 0)
const drivers = { playwright: require('playwright').chromium, feather: chromium }
const config = {
  rounds, jobs, warmups: 3, delayMs: 4, fields: 12, node: process.version, platform: process.platform,
  executable: values.executable ?? chromium.executablePath({ headlessShell: true }),
  playwright: require('playwright/package.json').version, feather: require('../package.json').version,
  sandbox: true, fast: true, readsOnly: values['reads-only'],
}
const read = path => readFileSync(path, 'utf8').trim()
if (values.previous) {
  const dir = resolve(values.previous)
  drivers.previous = (await import(pathToFileURL(join(dir, 'index.js')))).chromium
  config.previous = JSON.parse(read(join(dir, 'package.json'))).version
}
if (process.platform === 'linux') {
  const group = read('/proc/self/cgroup').match(/^0::(.*)$/m)?.[1]
  if (group) {
    const root = join('/sys/fs/cgroup', group)
    config.limits = { cpuMax: read(join(root, 'cpu.max')), memoryMax: read(join(root, 'memory.max')) }
  }
}

async function trial(name) {
  const browser = await drivers[name].launch({
    executablePath: config.executable, chromiumSandbox: true, headless: true,
    ...(name === 'playwright' ? { args: ['--disable-frame-rate-limit', '--disable-gpu-vsync', '--disable-gpu-compositing'] } : { fast: true }),
  })
  try {
    config.chromium ??= browser.version()
    assert.equal(browser.version(), config.chromium)
    const page = await browser.newPage({ viewport: { width: 800, height: 450 } })
    const selectors = Array.from({ length: config.fields }, (_, i) => '#item' + i)
    await page.setContent(`<input value="ABCD"><button>Save</button>
      ${selectors.map(css => `<p id="${css.slice(1)}">${css}</p>`).join('')}
      <script>
        window.shortcuts = window.clicks = window.doubles = 0
        document.querySelector('input').onkeydown = e => {
          if (e.isTrusted && (e.ctrlKey || e.metaKey) && e.key === 'a') shortcuts++
        }
        const button = document.querySelector('button')
        button.onclick = e => { if (e.isTrusted && e.detail === clicks % 2 + 1) clicks++ }
        button.ondblclick = e => { if (e.isTrusted && e.detail === 2) doubles++ }
      </script>`)
    const means = {}
    async function measure(key, run, verify) {
      let total = 0
      for (let i = 0; i < jobs + config.warmups; ++i) {
        const start = performance.now()
        const result = await run(i)
        if (i >= config.warmups) total += performance.now() - start
        await verify(result, i)
      }
      means[key] = total / jobs
    }
    const field = i => selectors[i % selectors.length]
    await measure('textContent', i => page.textContent(field(i)), (v, i) => assert.equal(v, field(i)))
    await measure('parallelReads', () => Promise.all(selectors.map(css => page.textContent(css))),
      values => assert.deepEqual(values, selectors))
    if (config.readsOnly) return means
    await page.focus('input')
    await measure('selectAll', () => page.keyboard.press('ControlOrMeta+a'), async (_, i) => {
      const state = await page.evaluate(() => {
        const el = document.querySelector('input')
        const state = [el.selectionStart, el.selectionEnd, window.shortcuts]
        el.setSelectionRange(1, 1)
        return state
      })
      assert.deepEqual(state, [0, 4, i + 1])
    })
    await measure('dblclick', () => page.dblclick('button'), async (_, i) => {
      assert.deepEqual(await page.evaluate('[clicks, doubles]'), [2 * (i + 1), i + 1])
    })
    // Include arming the timer. Extract and dispose Playwright's result handle
    // after timing so all drivers pay only for the same page operations.
    await measure('delayedPredicate', async () => {
      await page.evaluate(ms => {
        window.ready = false
        setTimeout(() => { window.ready = true }, ms)
      }, config.delayMs)
      return page.waitForFunction(() => window.ready)
    }, async result => {
      if (name !== 'playwright') return assert.equal(result, true)
      assert.equal(await result.jsonValue(), true)
      await result.dispose()
    })
    return means
  } finally { await browser.close() }
}

const order = Object.keys(drivers), samples = []
for (let round = 1; round <= rounds; round++) {
  const row = { round, order: [...order] }
  for (const name of order) row[name] = await trial(name)
  samples.push(row)
  order.push(order.shift())
}
const medianMsPerJob = {}
for (const key of Object.keys(samples[0].feather)) {
  medianMsPerJob[key] = {}
  for (const name of order) {
    const sorted = samples.map(row => row[name][key]).sort((a, b) => a - b)
    medianMsPerJob[key][name] = (sorted[Math.floor((rounds - 1) / 2)] + sorted[Math.floor(rounds / 2)]) / 2
  }
}
console.log(JSON.stringify({ config, medianMsPerJob, samples }, null, 2))
