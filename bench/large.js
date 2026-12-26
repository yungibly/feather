// node bench/large.js [--shell | --executable PATH] [--rounds 5] [--standard-png]
// Same benchmark dependencies as warm.js. Each driver/format has a fresh Node
// process. Peak RSS includes startup and warmup, excluding Chromium and the verifier.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'

const require = createRequire(import.meta.url)
const viewport = { width: 1920, height: 1080 }
const hash = data => createHash('sha256').update(data).digest('hex')
const shotPath = (dir, driver, type, i) => join(dir, driver + '-' + i + '.' + type)

function limits() {
  if (!existsSync('/proc/self/cgroup')) return null
  const membership = readFileSync('/proc/self/cgroup', 'utf8').match(/^0::(.*)$/m)?.[1]
  if (!membership) return null
  const counter = file => {
    const path = join('/sys/fs/cgroup', membership, file)
    return existsSync(path) ? readFileSync(path, 'utf8').trim() : null
  }
  return { membership, cpuMax: counter('cpu.max'), memoryMax: counter('memory.max') }
}

async function worker(driver, type, dir, { executablePath, rounds, standardPNG, quality, matched, binaryPipe, baseline }) {
  const own = driver !== 'playwright'
  const entry = driver === 'baseline' ? pathToFileURL(join(baseline, 'index.js')).href : '../index.js'
  const { chromium } = own ? await import(entry) : require('playwright')
  const launch = { executablePath, chromiumSandbox: true }
  if (own) launch.fast = true
  else if (matched) launch.args = ['--disable-frame-rate-limit', '--disable-gpu-vsync', '--disable-gpu-compositing']
  if (driver === 'feather' && binaryPipe) launch.binaryPipe = true
  const browser = await chromium.launch(launch)
  try {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 1 })
    await page.setContent('<!doctype html><style>body{margin:0}canvas{display:block}</style><canvas></canvas>')
    await page.evaluate(() => {
      const canvas = document.querySelector('canvas')
      canvas.width = innerWidth
      canvas.height = innerHeight
      const ctx = canvas.getContext('2d')
      const { width, height } = canvas
      const image = ctx.createImageData(width, height)
      let x = 23
      for (let i = 0; i < image.data.length; i += 4) {
        x = (Math.imul(x, 1664525) + 1013904223) >>> 0
        image.data[i] = x >>> 8 & 255
        image.data[i + 1] = x >>> 16 & 255
        image.data[i + 2] = x >>> 24
        image.data[i + 3] = 255
      }
      ctx.putImageData(image, 0, 0)
    })
    const options = { type }
    if (type === 'jpeg') options.quality = quality
    else if (own && standardPNG) options.optimizeForSpeed = false
    const samples = []
    for (let i = 0; i <= rounds; i++) {
      // A visible change catches stale frames. Time screenshot and disk write only.
      await page.evaluate(i => {
        const ctx = document.querySelector('canvas').getContext('2d')
        ctx.fillStyle = i % 2 ? 'red' : 'blue'
        ctx.fillRect(0, 0, 32, 32)
      }, i)
      const file = shotPath(dir, driver, type, i)
      const start = performance.now()
      const data = await page.screenshot({ ...options, path: file })
      const ms = performance.now() - start
      if (i) samples.push({ ms, bytes: data.length, digest: hash(data) })
    }
    return { version: browser.version(), peakNodeMiB: process.resourceUsage().maxRSS / 1024, samples, limits: limits() }
  } finally {
    await browser.close()
  }
}

function verify(data, type, sample) {
  assert.equal(hash(data), sample.digest, 'File differs from the returned screenshot')
  assert(data.length > 1_000_000, 'Expected high-entropy image')
  if (type === 'png') {
    assert.equal(data.subarray(0, 16).toString('hex'), '89504e470d0a1a0a0000000d49484452')
    assert.equal(data.readUInt32BE(16), viewport.width)
    assert.equal(data.readUInt32BE(20), viewport.height)
    assert.equal(data.subarray(-8).toString('hex'), '49454e44ae426082')
  } else {
    assert.equal(data.readUInt16BE(0), 0xffd8)
    assert.equal(data.readUInt16BE(data.length - 2), 0xffd9)
    const sof = data.indexOf(Buffer.from([0xff, 0xc0])) // Chromium baseline JPEG
    assert(sof > 0)
    assert.equal(data.readUInt16BE(sof + 5), viewport.height)
    assert.equal(data.readUInt16BE(sof + 7), viewport.width)
  }
}

async function compare() {
  const { values } = parseArgs({ options: {
    executable: { type: 'string' }, shell: { type: 'boolean' },
    rounds: { type: 'string' }, 'standard-png': { type: 'boolean' },
    matched: { type: 'boolean' }, 'binary-pipe': { type: 'boolean' }, baseline: { type: 'string' },
  } })
  const { chromium } = await import('../index.js')
  const rounds = Number(values.rounds ?? 5)
  assert(Number.isSafeInteger(rounds) && rounds > 0, 'Expected positive --rounds')
  const config = {
    viewport, dpr: 1, quality: 90, warmups: 1, rounds, standardPNG: !!values['standard-png'],
    matched: !!values.matched, binaryPipe: !!values['binary-pipe'],
    baseline: values.baseline && resolve(values.baseline),
    baselineVersion: values.baseline && require(resolve(values.baseline, 'package.json')).version,
    executablePath: values.executable ?? chromium.executablePath({ headlessShell: values.shell }),
    node: process.version, playwright: require('playwright/package.json').version,
    feather: require('../package.json').version, featherFast: true, sandbox: true, limits: limits(),
  }
  const dir = mkdtempSync(join(tmpdir(), 'feather-large-'))
  const results = {}
  try {
    const order = ['playwright', 'feather']
    if (config.baseline) order.push('baseline')
    for (const type of ['png', 'jpeg']) {
      const row = results[type] = { byteMatches: 0, pixelMatches: 0 }
      for (const driver of order) {
        const { stdout } = await promisify(execFile)(process.execPath,
          [import.meta.filename, 'worker', driver, type, dir, JSON.stringify(config)])
        const { version, peakNodeMiB, samples, limits } = JSON.parse(stdout)
        assert.deepEqual(limits, config.limits)
        config.chromium ??= version
        assert.equal(version, config.chromium)
        assert.equal(samples.length, rounds)
        const times = samples.map(s => s.ms).sort((a, b) => a - b)
        const medianMs = (times[Math.floor((rounds - 1) / 2)] + times[Math.floor(rounds / 2)]) / 2
        row[driver] = { peakNodeMiB, medianMs, samples }
      }
      order.reverse()
    }
    // Verify only after all workers have exited.
    for (const [type, row] of Object.entries(results)) {
      for (let i = 0; i < rounds; i++) {
        const images = order.map(driver => {
          const { samples } = row[driver]
          const data = readFileSync(shotPath(dir, driver, type, i + 1))
          verify(data, type, samples[i])
          if (i) assert.notEqual(samples[i].digest, samples[i - 1].digest, 'Stale screenshot')
          return data
        })
        const [a, ...others] = images
        if (others.every(b => a.equals(b))) row.byteMatches++
        else {
          const { PNG } = require('pngjs')
          assert(type === 'png' && !config.standardPNG && others.every(b => PNG.sync.read(a).data.equals(PNG.sync.read(b).data)),
            type + ' mismatch on capture ' + (i + 1))
        }
        row.pixelMatches++
      }
    }
    return { config, ...results }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const [mode, driver, type, dir, options] = process.argv.slice(2)
if (mode === 'worker') console.log(JSON.stringify(await worker(driver, type, dir, JSON.parse(options))))
else console.log(JSON.stringify(await compare(), null, 2))
