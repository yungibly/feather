import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { chromium } from '../index.js'
import { fixture, check } from './fixture.js'
import { html as checkoutHTML } from './checkout.js'

const { values } = parseArgs({ options: {
  budget: { type: 'string' }, rounds: { type: 'string' }, mode: { type: 'string' },
  executable: { type: 'string' }, json: { type: 'boolean' },
  matched: { type: 'boolean' }, compare: { type: 'boolean' },
  deferred: { type: 'boolean' }, baseline: { type: 'string' },
  'standard-png': { type: 'boolean' }, shell: { type: 'boolean' },
  prefetch: { type: 'string', default: 'off' },
  scenario: { type: 'string', default: 'form' },
} })
const rounds = Number(values.rounds ?? 3)
const budgetSeconds = Number(values.budget ?? 10)
const mode = values.mode ?? 'page'
assert(Number.isSafeInteger(rounds) && rounds > 0, 'Provide a positive integer for --rounds')
assert(Number.isFinite(budgetSeconds) && budgetSeconds > 0, 'Provide positive seconds for --budget')
assert(['page', 'isolated'].includes(mode), 'Use --mode page or --mode isolated')
assert(['off', 'feather', 'both'].includes(values.prefetch), 'Use --prefetch off, feather, or both')
assert(mode === 'isolated' || values.prefetch === 'off', 'Prefetch only applies to isolated jobs')
assert(['form', 'checkout'].includes(values.scenario), 'Use --scenario form or --scenario checkout')
assert(!values.deferred || values.scenario === 'form', '--deferred applies to the form only')

// Both drivers and their Chromium children inherit the same Linux cgroup.
// All cgroup counters cover the entire group, including other tasks on the host.
const read = path => readFileSync(path, 'utf8').trim()
const membership = pid => read('/proc/' + pid + '/cgroup')
const path = join('/sys/fs/cgroup', membership('self').match(/^0::(.*)$/m)[1])
const counter = file => read(join(path, file))
const counters = file => Object.fromEntries(counter(file).split('\n').map(line => {
  const [name, value] = line.split(' ')
  return [name, Number(value)]
}))
const limits = () => ({
  membership: membership('self'), cpuMax: counter('cpu.max'), memoryMax: counter('memory.max'),
})
const require = createRequire(import.meta.url)
const baseline = values.baseline && resolve(values.baseline)
const config = {
  mode, scenario: values.scenario, budgetSeconds, rounds, warmups: 3, matched: !!values.matched, compare: !!values.compare,
  standardPNG: !!values['standard-png'],
  deferred: !!values.deferred,
  prefetch: values.prefetch,
  executable: values.executable ?? chromium.executablePath({ headlessShell: values.shell }),
  sandbox: true, node: process.version,
  playwright: require('playwright/package.json').version, feather: require('../package.json').version,
  baseline: baseline ? JSON.parse(read(join(baseline, 'package.json'))).version : undefined,
  limits: limits(), memorySampleMs: 50,
}
assert(/^\d+ \d+$/.test(config.limits.cpuMax) && /^\d+$/.test(config.limits.memoryMax),
  'Run both workers in one cgroup v2 with finite cpu.max and memory.max')

const dir = mkdtempSync(join(tmpdir(), 'feather-warm-'))
const output = join(dir, 'review.png')

async function trial(driver) {
  assert.deepEqual(limits(), config.limits)
  const worker = spawn(process.execPath, [
    join(import.meta.dirname, 'warm-worker.js'), driver === 'baseline' ? 'feather' : driver, config.executable, mode,
    config.matched ? 'matched' : 'default',
    config.standardPNG ? 'standard' : 'fast',
    config.prefetch, config.scenario,
    ...(driver === 'baseline' ? [pathToFileURL(join(baseline, 'index.js')).href] : []),
  ], { stdio: ['pipe', 'pipe', 'inherit'] })
  const closed = once(worker, 'close')
  const lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]()
  const readReply = async () => {
    const { value, done } = await lines.next()
    assert(!done, driver + ' worker exited without a reply')
    return JSON.parse(value)
  }
  let previous
  const run = async id => {
    const job = fixture(id, output, config.deferred)
    if (config.scenario === 'checkout') job.html = checkoutHTML
    worker.stdin.write(JSON.stringify(job) + '\n')
    const png = check(await readReply(), id, output)
    if (previous) assert(!png.equals(previous), driver + ' returned an unchanged screenshot for job ' + id)
    previous = png
    return png
  }

  let sampler
  try {
    const { version } = await readReply()
    assert.equal(membership(worker.pid), config.limits.membership)
    config.chromium ??= version
    assert.equal(version, config.chromium)
    for (let id = 0; id > -config.warmups; id--) await run(id)
    assert.deepEqual(limits(), config.limits)

    let completed = 0
    const images = []
    let pngBytes = 0
    let peak = Number(counter('memory.current'))
    const sample = () => { peak = Math.max(peak, Number(counter('memory.current'))) }
    sampler = setInterval(sample, config.memorySampleMs)
    const before = counters('memory.events')
    const cpu = counters('cpu.stat').usage_usec
    const start = performance.now()
    const deadline = start + budgetSeconds * 1000
    while (performance.now() < deadline) {
      const png = await run(completed + 1)
      if (performance.now() > deadline) break
      completed++
      pngBytes += png.length
      if (config.compare) images.push(png)
    }
    // Include any overrun in resource counters, never in completed job counts.
    const elapsed = (performance.now() - start) / 1000
    const cpuSeconds = (counters('cpu.stat').usage_usec - cpu) / 1e6
    clearInterval(sampler)
    sample()
    const events = counters('memory.events')
    for (const key in events) events[key] -= before[key]
    assert.equal(events.oom_kill, 0, 'An OOM kill invalidated this trial')
    assert.deepEqual(limits(), config.limits)
    assert.equal(membership(worker.pid), config.limits.membership)
    const stats = {
      completed, jobsPerSecond: completed / budgetSeconds, secondsIncludingOverrun: elapsed,
      pngBytes,
      cgroupCpuSeconds: cpuSeconds, cgroupSampledPeakMiB: peak / 2 ** 20, memoryEvents: events,
    }
    return { stats, images }
  } finally {
    clearInterval(sampler)
    worker.stdin.end()
    const [code, signal] = await closed
    assert.equal(code, 0, driver + ' exited with ' + (signal ?? code))
    assert.deepEqual(limits(), config.limits)
  }
}

function median(values) {
  const sorted = values.toSorted((a, b) => a - b)
  return (sorted[Math.floor((values.length - 1) / 2)] + sorted[Math.floor(values.length / 2)]) / 2
}

const samples = []
function verify(a, b, round) {
  const pixelMatches = Math.min(a.length, b.length)
  let byteMatches = 0
  assert(pixelMatches > 0, 'No common images to compare. Increase --budget')
  for (let i = 0; i < pixelMatches; i++) {
    if (a[i].equals(b[i])) {
      byteMatches++
      continue
    }
    const { PNG } = require('pngjs')
    assert(!config.standardPNG && PNG.sync.read(a[i]).data.equals(PNG.sync.read(b[i]).data),
      `PNG mismatch, round ${round} job ${i + 1}`)
  }
  return { pixelMatches, byteMatches }
}

try {
  const order = ['playwright', 'feather']
  if (baseline) order.push('baseline')
  for (let round = 1; round <= rounds; round++) {
    const sample = { round, order: [...order] }
    const shots = {}
    for (const driver of order) {
      const { stats, images } = await trial(driver)
      sample[driver] = stats
      shots[driver] = images
      console.error(`[${round}/${rounds}] ${driver}: ${stats.completed} verified jobs`)
    }
    if (config.compare) {
      Object.assign(sample, verify(shots.feather, shots.playwright, round))
      if (baseline) sample.baselineMatches = verify(shots.feather, shots.baseline, round)
    }
    samples.push(sample)
    order.push(order.shift())
  }
  const summary = {}
  for (const driver of order)
    summary[driver] = median(samples.map(sample => sample[driver].completed))
  summary.featherVsPlaywright = summary.playwright ? summary.feather / summary.playwright : null
  if (baseline) summary.featherVsBaseline = summary.baseline ? summary.feather / summary.baseline : null
  if (values.json) console.log(JSON.stringify({ config, samples, summary }, null, 2))
  else console.log('Median completed jobs and throughput ratio', summary)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
