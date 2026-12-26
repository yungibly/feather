// Warm Chromium, fresh browser context per form. See prefetch.md.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium } from '../index.js'
import { fixture } from './fixture.js'

const { values } = parseArgs({ options: {
  baseline: { type: 'string' }, executable: { type: 'string' },
  devices: { type: 'boolean' },
  jobs: { type: 'string', default: '36' }, rounds: { type: 'string', default: '3' },
} })
const previous = values.devices ? '0.4.0' : '0.3.0'
assert(values.baseline, `Pass --baseline DIR containing the extracted Feather ${previous} package`)
const require = createRequire(import.meta.url)
const baseline = resolve(values.baseline)
const drivers = {
  previous: (await import(pathToFileURL(join(baseline, 'index.js')))).chromium,
  current: chromium, playwright: require('playwright').chromium,
}
const read = file => readFileSync(file, 'utf8').trim()
const group = read('/proc/self/cgroup').match(/^0::(.*)$/m)?.[1]
assert(group, 'Use a Linux cgroup v2 host')
const counter = file => read(join('/sys/fs/cgroup', group, file))
const limits = () => ({ group, cpuMax: counter('cpu.max'), memoryMax: counter('memory.max') })
const cpu = () => Number(counter('cpu.stat').match(/^usage_usec (\d+)/m)[1]) / 1e6
const kills = () => Number(counter('memory.events').match(/^oom_kill (\d+)/m)[1])
const { html, viewport } = fixture(0)
const devices = values.devices ? [
  { viewport, deviceScaleFactor: 1, isMobile: false, hasTouch: false,
    locale: 'de-DE', timezoneId: 'Europe/Berlin', userAgent: 'Desktop/1' },
  { viewport: { width: 400, height: 450 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    locale: 'fr-FR', timezoneId: 'Asia/Tokyo', userAgent: 'Mobile/1' },
] : undefined
const documentHTML = devices
  ? html.replace('<title>', '<meta name="viewport" content="width=device-width,initial-scale=1"><title>')
  : html
const device = id => devices?.[Math.abs(id % 2)]
const config = {
  rounds: Number(values.rounds), jobs: Number(values.jobs), warmups: 3, viewport: devices ? undefined : viewport, devices,
  previous: require(join(baseline, 'package.json')).version, current: require('../package.json').version,
  playwright: require('playwright/package.json').version, node: process.version,
  executable: values.executable ?? chromium.executablePath({ headlessShell: true }),
  limits: limits(), sandbox: true, standardPNG: true, prefetch: true,
  flags: ['--disable-frame-rate-limit', '--disable-gpu-vsync', '--disable-gpu-compositing'],
}
assert.equal(config.previous, previous)
assert(/^\d+ \d+$/.test(config.limits.cpuMax) && /^\d+$/.test(config.limits.memoryMax), 'Use finite CPU and memory limits')
for (const n of [config.jobs, config.rounds]) assert(Number.isSafeInteger(n) && n > 0)

const header = id => id % 2 ? 'form-' + id : undefined
const server = createServer((req, res) => {
  const id = Number(req.url.match(/^\/(-?\d+)\/form$/)?.[1])
  if (!Number.isInteger(id)) return res.writeHead(404).end()
  if (req.headers.cookie || req.headers['x-job'] !== header(id)) return res.writeHead(409).end()
  const profile = device(id)
  if (profile && (req.headers['user-agent'] !== profile.userAgent ||
    req.headers['accept-language']?.split(',')[0] !== profile.locale)) return res.writeHead(409).end()
  res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store', 'Set-Cookie': `job=${id}; Path=/` })
  res.end(documentHTML)
})
const options = id => ({
  viewport, ...device(id), baseURL: `http://127.0.0.1:${server.address().port}/${id}/`,
  extraHTTPHeaders: header(id) ? { 'x-job': header(id) } : undefined,
  colorScheme: id % 2 ? 'dark' : 'light',
})

async function trial(driver) {
  const pw = driver === 'playwright'
  const browser = await drivers[driver].launch({ executablePath: config.executable, chromiumSandbox: true,
    ...(pw ? { args: config.flags } : { fast: true }) })
  const seen = new Set(), images = []
  let spare, cdp
  try {
    config.chromium ??= browser.version()
    assert.equal(browser.version(), config.chromium)
    cdp = pw ? await browser.newBrowserCDPSession() : browser
    async function job(id) {
      const settings = options(id)
      const page = await (spare ?? browser.newPage(pw ? settings : { ...settings, prefetch: id > 0 }))
      // Give Playwright advance knowledge of the next job's settings. Feather
      // can only speculate from the current job's settings.
      if (pw && id > 0) spare = browser.newPage(options(id + 1))
      try {
        assert.equal((await page.goto('form')).status(), 200)
        assert.equal(page.url(), settings.baseURL + 'form')
        const { targetInfos } = await cdp.send('Target.getTargets')
        const key = targetInfos.find(t => t.type === 'page' && t.url === page.url())?.browserContextId
        assert(key && !seen.has(key), 'Missing or reused Chromium browser context')
        seen.add(key)
        await page.fill('#task', 'Job ' + id)
        await page.click('button')
        const result = await page.evaluate(() => {
          const fresh = localStorage.length === 0
          localStorage.setItem('previous', location.pathname)
          return [fresh, document.cookie, matchMedia('(prefers-color-scheme: dark)').matches,
            document.querySelector('output').textContent]
        })
        assert.deepEqual(result, [true, 'job=' + id, !!(id % 2), 'Saved Job ' + id])
        if (devices) {
          const observed = await page.evaluate(() => [
            innerWidth, innerHeight, devicePixelRatio, navigator.maxTouchPoints > 0,
            navigator.language, Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.userAgent,
          ])
          assert.deepEqual(observed, [settings.viewport.width, settings.viewport.height, settings.deviceScaleFactor,
            settings.hasTouch, settings.locale, settings.timezoneId, settings.userAgent])
        }
        const png = await page.screenshot(pw ? {} : { optimizeForSpeed: false })
        const dpr = settings.deviceScaleFactor ?? 1
        assert.equal(png.readUInt32BE(16), settings.viewport.width * dpr)
        assert.equal(png.readUInt32BE(20), settings.viewport.height * dpr)
        if (id > 0) images.push(png)
      } finally { await page.close() }
    }
    for (let i = 1 - config.warmups; i <= 0; i++) await job(i)
    assert.deepEqual(limits(), config.limits)
    const before = kills(), initial = cpu(), start = performance.now()
    for (let id = 1; id <= config.jobs; id++) await job(id)
    const seconds = (performance.now() - start) / 1000, cpuSeconds = cpu() - initial
    assert.equal(kills(), before)
    assert.deepEqual(limits(), config.limits)
    const freshContexts = seen.size - config.warmups
    assert.equal(freshContexts, config.jobs)
    assert.equal(images.length, config.jobs)
    for (let i = 1; i < images.length; ++i) assert(!images[i].equals(images[i - 1]), 'Stale screenshot')
    return { images, stats: { driver, seconds, cpuSeconds, freshContexts, jobsPerSecond: config.jobs / seconds } }
  } finally {
    try {
      if (spare) await (await spare).close()
      if (!pw) await browser.clearPrefetch()
      if (cdp) assert.deepEqual((await cdp.send('Target.getBrowserContexts')).browserContextIds, [])
    } finally { await browser.close() }
  }
}

const trials = [], names = Object.keys(drivers)
let identicalPairs = 0
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  for (let i = 0; i < config.rounds; i++) {
    const images = {}
    for (const driver of names) {
      const result = await trial(driver)
      images[driver] = result.images
      trials.push({ round: i + 1, ...result.stats })
    }
    for (const driver of ['previous', 'playwright']) for (const [j, png] of images.current.entries()) {
      assert(png.equals(images[driver][j]), `PNG mismatch with ${driver} in round ${i + 1}, job ${j + 1}`)
      identicalPairs++
    }
    names.push(names.shift())
  }
} finally { server.close(); server.closeAllConnections() }

const medianJobsPerSecond = Object.fromEntries(names.map(driver => {
  const rates = trials.filter(t => t.driver === driver).map(t => t.jobsPerSecond).sort((a, b) => a - b)
  return [driver, (rates[Math.floor(rates.length / 2)] + rates[Math.floor((rates.length - 1) / 2)]) / 2]
}))
console.log(JSON.stringify({ config, trials, identicalPairs, medianJobsPerSecond }, null, 2))
