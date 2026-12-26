// Compare verified DOM reads on a warm page. See inspect.md for the controls.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { chromium } from '../index.js'

const require = createRequire(import.meta.url)
const { values } = parseArgs({ options: {
  baseline: { type: 'string' }, executable: { type: 'string' }, check: { type: 'boolean' },
  rounds: { type: 'string', default: '5' }, jobs: { type: 'string', default: '120' },
} })
assert(values.baseline, 'Pass --baseline /path/to/v0.3.0/bin/feather.js')
const current = join(import.meta.dirname, '../bin/feather.js')
const version = file => execFileSync(process.execPath, [file, '--version'], { encoding: 'utf8' }).trim()
const modes = ['inspect', 'baselineSeparate', 'playwrightSeparate', 'baselineGrouped', 'playwrightGrouped']
const config = {
  jobs: Number(values.jobs), rounds: Number(values.rounds), warmups: 12, fields: 12,
  feather: version(current), baseline: version(values.baseline),
  playwright: require('playwright/package.json').version, node: process.version, platform: process.platform,
  executable: values.executable ?? chromium.executablePath({ headlessShell: true }),
  sandbox: true, viewport: { width: 1280, height: 720 },
}
for (const n of [config.jobs, config.rounds]) assert(Number.isSafeInteger(n) && n > 0)
if (process.platform === 'linux') {
  const read = file => readFileSync(file, 'utf8').trim()
  const group = read('/proc/self/cgroup').match(/^0::(.*)$/m)?.[1]
  if (group) {
    const dir = join('/sys/fs/cgroup', group)
    config.limits = { cpuMax: read(join(dir, 'cpu.max')), memoryMax: read(join(dir, 'memory.max')) }
  }
}

// The identical fixture and expressions are prepared before any timed section.
// Rotate the selector order to catch stale replies without timing DOM writes.
const fields = Array.from({ length: config.fields }, (_, i) => ({
  id: 'item' + i, text: 'Item ' + i, visible: i % 5 !== 4,
}))
const html = '<!doctype html>' + fields.map(f =>
  `<p id="${f.id}" ${f.visible ? '' : 'hidden'}>${f.text}</p>`).join('')
function read(css) {
  const nodes = document.querySelectorAll(css)
  const el = nodes[0]
  const { width, height } = el.getBoundingClientRect()
  return { count: nodes.length, text: el.textContent,
    visible: width > 0 && height > 0 && getComputedStyle(el).visibility === 'visible' }
}
const jobs = fields.map((_, i) => {
  const rotated = [...fields.slice(i), ...fields.slice(0, i)]
  const selectors = rotated.map(f => '#' + f.id)
  return {
    expected: rotated.map(({ text, visible }) => ({ count: 1, text, visible })),
    separate: selectors.map(css => `(${read})(${JSON.stringify(css)})`),
    grouped: `${JSON.stringify(selectors)}.map(${read})`,
    selectors,
  }
})

async function cli(mode) {
  const script = mode === 'inspect' ? current : values.baseline
  const child = spawn(process.execPath, [script, 'session', '--fast', '--executable', config.executable],
    { stdio: ['pipe', 'pipe', 'inherit'] })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  async function command(task) {
    child.stdin.write(JSON.stringify(task) + '\n')
    const { value, done } = await lines.next()
    assert(!done, mode + ' exited before replying')
    const reply = JSON.parse(value)
    assert(reply.ok, reply.error)
    return reply.results
  }
  return {
    async setup() {
      const [ua] = await command({ html, actions: [{ evaluate: 'navigator.userAgent' }] })
      return ua
    },
    async run(job) {
      if (mode === 'baselineSeparate') return command({ actions: job.separate.map(evaluate => ({ evaluate })) })
      const action = mode === 'inspect' ? { inspect: job.selectors } : { evaluate: job.grouped }
      return (await command({ actions: [action] }))[0]
    },
    async close() {
      child.stdin.end()
      assert.equal((await closed)[0], 0)
    },
  }
}

async function playwright(mode) {
  const browser = await require('playwright').chromium.launch({
    executablePath: config.executable, chromiumSandbox: true,
    args: ['--disable-frame-rate-limit', '--disable-gpu-vsync', '--disable-gpu-compositing'],
  })
  config.chromium = browser.version()
  let page
  return {
    async setup() {
      page = await browser.newPage({ viewport: config.viewport })
      await page.setContent(html)
      return page.evaluate('navigator.userAgent')
    },
    async run(job) {
      if (mode === 'playwrightGrouped') return page.evaluate(job.grouped)
      const results = []
      for (const expression of job.separate) results.push(await page.evaluate(expression))
      return results
    },
    close: () => browser.close(),
  }
}

async function trial(mode) {
  const worker = await (mode.startsWith('playwright') ? playwright(mode) : cli(mode))
  async function verify(n) {
    for (let i = 0; i < n; i++) {
      const job = jobs[i % jobs.length]
      assert.deepEqual(await worker.run(job), job.expected)
    }
  }
  try {
    const ua = await worker.setup()
    config.userAgent ??= ua
    assert.equal(ua, config.userAgent)
    await verify(config.warmups)
    if (values.check) return
    const start = performance.now()
    await verify(config.jobs)
    return (performance.now() - start) / config.jobs
  } finally { await worker.close() }
}

const samples = []
for (let round = 0; round < (values.check ? 1 : config.rounds); round++) {
  const first = round % modes.length
  const sample = {}
  for (const mode of [...modes.slice(first), ...modes.slice(0, first)]) sample[mode] = await trial(mode)
  samples.push(sample)
}
if (values.check) console.log('Verified all five modes')
else {
  const medians = {}
  for (const mode of modes) {
    const sorted = samples.map(s => s[mode]).sort((a, b) => a - b)
    medians[mode] = (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2
  }
  console.log(JSON.stringify({ config, msPerCommand: samples, medianMsPerCommand: medians }, null, 2))
}
