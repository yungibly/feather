import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { chromium } from '../index.js'
import { fixture, check } from './fixture.js'

const { values } = parseArgs({ options: {
  jobs: { type: 'string' }, budget: { type: 'string' }, rounds: { type: 'string' },
  executable: { type: 'string' }, 'no-sandbox': { type: 'boolean' }, json: { type: 'boolean' },
} })
const rounds = Number(values.rounds ?? 3)
const jobs = Number(values.jobs ?? 12)
const budget = Number(values.budget ?? 0)
assert(!values.budget || !values.jobs, 'Choose either --jobs or --budget')
assert(Number.isSafeInteger(rounds) && rounds > 0, '--rounds must be a positive integer')
assert(Number.isSafeInteger(jobs) && jobs > 0, '--jobs must be a positive integer')
if (values.budget !== undefined) assert(Number.isFinite(budget) && budget > 0, '--budget needs positive seconds')

const executable = values.executable ?? chromium.executablePath()
const sandbox = !values['no-sandbox']
const require = createRequire(import.meta.url)
const config = {
  node: process.version, platform: process.platform, arch: process.arch,
  playwright: require('playwright/package.json').version, feather: require('../package.json').version,
  executable, sandbox, rounds, ...(budget ? { budgetSeconds: budget } : { jobs }),
}
const dir = mkdtempSync(join(tmpdir(), 'feather-bench-'))
const path = join(dir, 'review.png')

async function trial(driver, mode = 'probe') {
  const limit = mode === 'probe' ? 1 : budget ? Infinity : jobs
  const args = mode === 'batch'
    ? ['bin/feather.js', 'batch', '--executable', executable, ...(sandbox ? [] : ['--no-sandbox'])]
    : ['bench/worker.js', driver, executable, sandbox ? 'on' : 'off', mode]
  let completed = 0
  let cpu = 0
  let driverPeakMiB = 0
  const start = performance.now()
  const deadline = budget && mode !== 'probe' ? start + budget * 1000 : Infinity
  do {
    const child = spawn(process.execPath, args, {
      cwd: join(import.meta.dirname, '..'), stdio: ['pipe', 'pipe', 'inherit'],
    })
    const closed = once(child, 'close')
    let stats
    let pending
    const send = () => {
      pending = completed + 1
      child.stdin.write(JSON.stringify(fixture(pending, path)) + '\n')
    }
    try {
      send()
      for await (const line of createInterface({ input: child.stdout })) {
        const message = JSON.parse(line)
        if (message.stats) {
          stats = message.stats
          continue
        }
        check(message, pending, path)
        pending = null
        if (performance.now() <= deadline) completed++
        if (mode !== 'fresh' && completed < limit && performance.now() < deadline) send()
        else child.stdin.end()
      }
    } finally {
      child.stdin.end()
    }
    const [code, signal] = await closed
    assert.equal(code, 0, `${driver} ${mode} exited with ${signal ?? code}`)
    assert.equal(pending, null, 'missing job response')
    if (mode === 'probe') return stats
    if (!budget) {
      cpu += stats.driverCpuMs
      driverPeakMiB = Math.max(driverPeakMiB, stats.driverPeakMiB)
    }
  } while (completed < limit && performance.now() < deadline)

  const seconds = (performance.now() - start) / 1000
  const jobsPerSecond = completed / (budget || seconds)
  if (budget) return { completed, jobsPerSecond, secondsIncludingCleanup: seconds }
  return { completed, jobsPerSecond, seconds, driverCpuMsPerJob: cpu / completed, driverPeakMiB }
}

function median(numbers) {
  const sorted = numbers.toSorted((a, b) => a - b)
  const half = sorted.length / 2
  return (sorted[Math.floor(half)] + sorted[Math.ceil(half) - 1]) / 2
}

try {
  const probes = { playwright: await trial('playwright'), feather: await trial('feather') }
  assert.equal(probes.playwright.chromium, probes.feather.chromium, 'Chromium versions differ')
  const cases = ['playwright fresh', 'feather fresh', 'playwright reused', 'feather reused']
  if (budget) cases.push('feather batch')
  const samples = Object.fromEntries(cases.map(key => [key, []]))
  for (let round = 0; round < rounds; round++) {
    for (const key of cases) {
      const run = await trial(...key.split(' '))
      samples[key].push(run)
      console.error(`[${round + 1}/${rounds}] ${key}  ${run.completed} jobs, ${run.jobsPerSecond.toFixed(2)} jobs/s`)
    }
    cases.push(cases.shift())
  }

  const summary = {}
  for (const [key, runs] of Object.entries(samples)) {
    summary[key] = Object.fromEntries(Object.keys(runs[0]).map(field => [field, median(runs.map(run => run[field]))]))
  }
  const ratio = (a, b) => summary[b].jobsPerSecond ? summary[a].jobsPerSecond / summary[b].jobsPerSecond : null
  const throughputRatios = {
    freshVsFresh: ratio('feather fresh', 'playwright fresh'),
    reusedVsReused: ratio('feather reused', 'playwright reused'),
    reusedVsFresh: ratio('feather reused', 'playwright fresh'),
  }
  if (budget) {
    throughputRatios.batchVsFresh = ratio('feather batch', 'playwright fresh')
    throughputRatios.batchVsReused = ratio('feather batch', 'playwright reused')
  }
  if (values.json) {
    console.log(JSON.stringify({ config, probes, summary, throughputRatios, samples }, null, 2))
  } else {
    const rounded = data => JSON.parse(JSON.stringify(data,
      (_, v) => typeof v === 'number' ? Number(v.toFixed(2)) : v))
    console.log(config)
    console.log('One-job probes (MiB)', rounded(probes))
    console.log('Medians')
    console.table(rounded(summary))
    console.log('Throughput ratios (Feather / Playwright)', rounded(throughputRatios))
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
