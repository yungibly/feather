// Median latency of a real locator.count() call on a loaded results page.
// Run with --baseline /path/to/feather-0.4.0 and Playwright installed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium } from '../index.js'

const require = createRequire(import.meta.url)
const { values } = parseArgs({ options: {
  baseline: { type: 'string' }, executable: { type: 'string' }, shell: { type: 'boolean' },
  rows: { type: 'string' }, rounds: { type: 'string' }, json: { type: 'boolean' },
} })
const rows = Number(values.rows ?? 1500), rounds = Number(values.rounds ?? 7)
assert(Number.isSafeInteger(rows) && rows >= 2, 'Provide at least two rows')
assert(Number.isSafeInteger(rounds) && rounds > 0, 'Provide a positive number of rounds')
const executablePath = values.executable ?? chromium.executablePath({ headlessShell: values.shell })
const html = '<!doctype html><main><h1>Reports</h1><label>Filter <input></label><ul>' +
  Array.from({ length: rows }, (_, i) => `
    <li ${i % 11 ? '' : 'hidden'}><article>
      <h2>Station #${i}</h2><a href="/">Status ${i}</a><span>Record ${i}</span>
      <button data-testid="review-${i}">Review <b>station ${i}</b></button>
      <nav><span>Open</span><span>View</span></nav>
    </article></li>`).join('') + '</ul></main>'
const drivers = { feather: chromium, playwright: require('playwright').chromium }
if (values.baseline) drivers.baseline = (await import(pathToFileURL(resolve(values.baseline, 'index.js')))).chromium

const config = {
  executablePath, rows, rounds, warmups: 2, node: process.version, platform: process.platform,
  sandbox: true, fast: true, viewport: { width: 1280, height: 720 },
  playwright: require('playwright/package.json').version, feather: require('../package.json').version,
  baseline: values.baseline && require(resolve(values.baseline, 'package.json')).version,
}
if (process.platform === 'linux') {
  const read = path => readFileSync(path, 'utf8').trim()
  const group = read('/proc/self/cgroup').match(/^0::(.*)$/m)?.[1]
  if (group) {
    const dir = join('/sys/fs/cgroup', group)
    config.limits = { cpuMax: read(join(dir, 'cpu.max')), memoryMax: read(join(dir, 'memory.max')) }
  }
}
const results = {}
for (const [name, driver] of Object.entries(drivers)) {
  const flags = name === 'playwright'
    ? { args: ['--disable-frame-rate-limit', '--disable-gpu-vsync', '--disable-gpu-compositing'] }
    : { fast: true }
  const browser = await driver.launch({ executablePath, headless: true, chromiumSandbox: true, ...flags })
  try {
    config.chromium ??= browser.version()
    assert.equal(browser.version(), config.chromium)
    const page = await browser.newPage({ viewport: config.viewport })
    await page.setContent(html)
    const queries = {
      button: i => page.getByRole('button', { name: 'Review station ' + i, exact: true }),
      link: i => page.getByRole('link', { name: 'Status ' + i, exact: true }),
      textbox: () => page.getByRole('textbox'),
      label: () => page.getByLabel('Filter', { exact: true }),
      testId: i => page.getByTestId('review-' + i),
      text: i => page.getByText('Record ' + i, { exact: true }),
      nestedText: i => page.getByText('Review station ' + i, { exact: true }),
      repeatedText: () => page.getByText('Open', { exact: true }),
      absentText: () => page.getByText('Not in the results'),
    }
    for (let r = -config.warmups; r < rounds; r++) {
      let id = (r + config.warmups) * 137 % (rows - 1)
      if (id % 11 === 0) id++
      for (const [key, query] of Object.entries(queries)) {
        const start = performance.now()
        const count = await query(id).count()
        const ms = performance.now() - start
        assert.equal(count, key === 'repeatedText' ? rows : key === 'absentText' ? 0 : 1, name + ' ' + key)
        if (r < 0) continue
        const group = results[key] ??= {}
        const samples = group[name] ??= []
        samples.push(ms)
      }
    }
  } finally { await browser.close() }
}
const median = samples => {
  const sorted = samples.slice().sort((a, b) => a - b)
  return (sorted[Math.floor((rounds - 1) / 2)] + sorted[Math.floor(rounds / 2)]) / 2
}
const medians = {}
for (const [key, group] of Object.entries(results)) {
  medians[key] = Object.fromEntries(Object.entries(group).map(([driver, samples]) => [driver, +median(samples).toFixed(3)]))
}
if (values.json) console.log(JSON.stringify({ config, medianMs: medians, samplesMs: results }, null, 2))
else {
  console.log(config)
  console.table(medians)
}
