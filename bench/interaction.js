// node bench/interaction.js --trigger click --rounds 3 > click.json
// Time trusted DOM interactions on a warm page, excluding image encoding.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium } from '../index.js'

const require = createRequire(import.meta.url)
const { values } = parseArgs({ options: {
  trigger: { type: 'string' }, rounds: { type: 'string' }, executable: { type: 'string' }, json: { type: 'boolean' },
} })
const trigger = values.trigger ?? 'input'
const rounds = Number(values.rounds ?? 3)
assert(['input', 'click'].includes(trigger), 'Use --trigger input or click')
assert(Number.isSafeInteger(rounds) && rounds > 0, 'Use a positive integer for --rounds')
const drivers = { playwright: require('playwright').chromium, feather: chromium }

function limits() {
  // Report cgroup v2 limits if available. Both launches inherit this process's group.
  if (process.platform !== 'linux') return null
  const read = file => readFileSync(file, 'utf8').trim()
  try {
    const membership = read('/proc/self/cgroup').match(/^0::(.*)$/m)?.[1]
    if (!membership) return null
    const dir = join('/sys/fs/cgroup', membership)
    return { membership, cpuMax: read(join(dir, 'cpu.max')), memoryMax: read(join(dir, 'memory.max')) }
  } catch { return null }
}

const config = {
  trigger, rounds, warmups: 4, jobsPerRound: 24, viewport: { width: 800, height: 450 },
  executable: values.executable ?? chromium.executablePath({ headlessShell: true }),
  sandbox: true, fastFeather: true, node: process.version, platform: process.platform, limits: limits(),
  playwright: require('playwright/package.json').version, feather: require('../package.json').version,
}

async function job(page, id, i) {
  // Permute 4–15 ms delays deterministically. Test both initial states at each delay.
  const delay = 4 + (Math.floor(i / 2) * 7) % 12
  const disabled = i % 4 === 1 || i % 4 === 2
  const click = trigger === 'click'
  await page.setContent(`<!doctype html><title>Delivery quote ${id}</title>
    <style>body{font:18px sans-serif;margin:40px} input,button{font:inherit;padding:8px}</style>
    <form><label>Order <input value="${click ? id : ''}"></label>
      ${click ? '<button id="start" type="button">Check availability</button>' : ''}
    </form><output>Pending</output>
    <script>
      (() => {
        const form = document.querySelector('form')
        const next = document.createElement('button')
        next.textContent = 'Request quote'
        next.id = 'next'
        if (${disabled}) { next.disabled = true; form.append(next) }
        const log = window.report = { events: [] }
        document.querySelector('${click ? '#start' : 'input'}').addEventListener('${trigger}', e => {
          log.events.push([e.type, e.isTrusted])
          log.initial = next.isConnected ? next.disabled ? 'disabled' : 'ready' : 'absent'
          log.start = performance.now()
          setTimeout(() => {
            if (!next.isConnected) form.append(next)
            next.disabled = false
            log.ready = performance.now()
          }, ${delay})
        })
        next.onclick = e => {
          log.clicked = performance.now()
          log.events.push([e.type, e.isTrusted])
        }
        form.onsubmit = e => {
          e.preventDefault()
          log.events.push([e.type, e.isTrusted])
          document.querySelector('output').value = 'Quote ' + document.querySelector('input').value
        }
      })()
    </script>`)
  if (click) await page.click('#start')
  else await page.fill('input', String(id))
  await page.click('#next')
  const result = await page.evaluate(() => ({
    ...window.report, text: document.querySelector('output').value,
    visible: !!document.querySelector('#next:enabled')?.getClientRects().length,
  }))
  assert.equal(result.initial, disabled ? 'disabled' : 'absent')
  assert.deepEqual(result.events, [[trigger, true], ['click', true], ['submit', true]])
  assert.equal(result.text, 'Quote ' + id)
  assert(result.visible && result.clicked >= result.ready && result.ready >= result.start)
  return { timer: result.ready - result.start, latency: result.clicked - result.ready }
}

function percentile(numbers, p = 0.5) {
  const sorted = numbers.toSorted((a, b) => a - b)
  const index = (sorted.length - 1) * p
  const i = Math.floor(index)
  return sorted[i] + (sorted[Math.ceil(index)] - sorted[i]) * (index - i)
}

async function trial(driver, round) {
  assert.deepEqual(limits(), config.limits)
  const browser = await drivers[driver].launch({
    executablePath: config.executable, headless: true, chromiumSandbox: true,
    ...(driver === 'feather' && { headlessShell: true, fast: true }),
  })
  try {
    config.chromium ??= browser.version()
    assert.equal(browser.version(), config.chromium)
    const page = await browser.newPage({ viewport: config.viewport })
    page.setDefaultTimeout(5000)
    for (let i = 0; i < config.warmups; i++) await job(page, -i - 1, i)
    const rows = []
    const start = performance.now()
    for (let i = 0; i < config.jobsPerRound; i++) rows.push(await job(page, round * 100 + i, i))
    const seconds = (performance.now() - start) / 1000
    const latency = rows.map(r => r.latency)
    assert.deepEqual(limits(), config.limits)
    return {
      completed: rows.length, seconds, jobsPerSecond: rows.length / seconds,
      timerP50Ms: percentile(rows.map(r => r.timer)),
      readyToClickP50Ms: percentile(latency), readyToClickP95Ms: percentile(latency, 0.95),
    }
  } finally { await browser.close() }
}

const samples = []
const order = Object.keys(drivers)
for (let round = 1; round <= rounds; round++) {
  const sample = { round, order: [...order] }
  for (const driver of order) {
    sample[driver] = await trial(driver, round)
    console.error(`[${round}/${rounds}] ${driver} ${sample[driver].jobsPerSecond.toFixed(2)} jobs/s`)
  }
  samples.push(sample)
  order.reverse()
}
const summary = {}
for (const driver of order) {
  summary[driver] = Object.fromEntries(Object.keys(samples[0][driver]).map(key =>
    [key, percentile(samples.map(row => row[driver][key]))]))
}
summary.featherVsPlaywright = summary.feather.jobsPerSecond / summary.playwright.jobsPerSecond
console.log(JSON.stringify({ config, samples, summary }, (_, v) => typeof v === 'number' ? +v.toFixed(3) : v, 2))
