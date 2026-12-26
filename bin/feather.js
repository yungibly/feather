#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { text } from 'node:stream/consumers'
import { chromium } from '../index.js'
import { expandURL, stream } from './batch.js'

const help = `Feather • headless Chromium for agents

  feather screenshot URL [-o capture.png] [--full-page | --selector CSS]
  feather sweep URL [--sizes 1440x900,390x844] [--themes light,dark] [-o directory]
  feather pdf URL [-o page.pdf]
  feather snapshot URL [--max-chars 4000]
  feather eval URL 'document.title'
  feather run script.mjs [...]       Run each default export with a fresh page
  feather batch [--jobs 1]           Read jobs as JSON lines from stdin
  feather session                    JSON lines on a single shared page
  feather guide                      Show practical usage examples
  feather --version                  Print installed version

  Use :5173 for http://localhost:5173 or --html FILE (- for stdin).
  --viewport WxH      Default 1280x720      --dpr N        Default 1
  --wait-for CSS      Wait for visibility  --dark         Emulate dark mode
  --wait-until STATE  load (default), domcontentloaded, commit, networkidle
  --timeout MS        Page waits (10000)   --out, -o FILE Use - for stdout
  --type FORMAT       png, jpeg or webp    --quality N    JPEG/WebP 0–100
  --transparent       Omit default background
  --fast              Speed up static jobs (changes animation timing and PNG compression)
  --shell             Use an installed Chrome Headless Shell
  --binary-pipe       Use binary CDP for large captures and script payloads
  --prefetch          Prepare one unused context ahead of the next batch job
  --executable PATH   Chromium binary (or set FEATHER_CHROMIUM)
  --connect URL       Use a dedicated CDP browser (HTTP or WebSocket)
  --no-sandbox        Disable the Chromium sandbox (unsafe)`

function argumentsForCLI() {
  const str = { type: 'string' }, bool = { type: 'boolean' }
  return parseArgs({
    allowPositionals: true,
    options: {
      help: { ...bool, short: 'h' }, out: { ...str, short: 'o' },
      version: { ...bool, short: 'v' }, sizes: str, themes: str,
      html: str, viewport: str, dpr: str, timeout: str, dark: bool, jobs: str, fast: bool,
      'full-page': bool, selector: str, 'wait-for': str, 'wait-until': str,
      'max-chars': str, type: str, quality: str, transparent: bool,
      executable: str, connect: str, shell: bool, prefetch: bool, 'no-sandbox': bool, 'binary-pipe': bool,
    },
  })
}

function viewportSize(size) {
  if (!/^\d+x\d+$/i.test(size)) throw new Error('Expected viewport size WIDTHxHEIGHT')
  const [width, height] = size.split(/x/i).map(Number)
  return { width, height }
}

function pageOptions(args) {
  const options = {}
  if (args.prefetch) options.prefetch = true
  if (args.viewport !== undefined) options.viewport = viewportSize(args.viewport)
  if (args.dpr !== undefined) options.deviceScaleFactor = Number(args.dpr)
  if (args.dark) options.colorScheme = 'dark'
  if (args.timeout !== undefined) options.timeout = Number(args.timeout)
  return options
}

function print(data) {
  console.log(JSON.stringify(data, (_, v) => typeof v === 'bigint' ? String(v) : v) ?? 'null')
}

async function execute(browser, cmd, args, rest) {
  const options = pageOptions(args)
  if (cmd === 'batch' || cmd === 'session')
    return stream(browser, options, Number(args.jobs ?? 1), cmd === 'session', {
      waitFor: args['wait-for'], waitUntil: args['wait-until'],
    })
  if (cmd === 'run') {
    for (const file of rest) {
      const { default: run } = await import(pathToFileURL(file))
      if (typeof run !== 'function') throw new Error(file + ' must export a default function')
      const value = await browser.withPage(run, options)
      if (value !== undefined) print(value)
    }
    return
  }
  const wait = { waitUntil: args['wait-until'] }
  let viewports, colorSchemes
  if (cmd === 'sweep') {
    viewports = (args.sizes ?? args.viewport ?? '1440x900,390x844').split(',').map(s => viewportSize(s.trim()))
    colorSchemes = args.themes?.split(',').map(s => s.trim())
    options.viewport = viewports[0]
    if (colorSchemes) options.colorScheme = colorSchemes[0]
  }
  await browser.withPage(async page => {
    if (args.html !== undefined) {
      const html = args.html === '-' ? await text(process.stdin) : await readFile(args.html, 'utf8')
      await page.setContent(html, wait)
    } else await page.goto(expandURL(rest.shift()), wait)
    if (cmd === 'sweep') return print(await page.sweep({
      viewports, colorSchemes, directory: args.out, fullPage: args['full-page'], waitFor: args['wait-for'],
    }))
    if (args['wait-for']) await page.waitForSelector(args['wait-for'])
    if (cmd === 'eval') return print(await page.evaluate(rest[0]))
    if (cmd === 'snapshot') return console.log(await page.snapshot({ maxChars: Number(args['max-chars'] ?? 4000) }))
    const out = args.out ?? (cmd === 'pdf' ? 'page.pdf' : 'capture.' + (args.type ?? 'png'))
    const path = out === '-' ? undefined : out
    const buffer = cmd === 'pdf' ? await page.pdf({ path }) : await page.screenshot({
      path, selector: args.selector, fullPage: args['full-page'], type: args.type,
      quality: args.quality === undefined ? undefined : Number(args.quality),
      omitBackground: args.transparent,
    })
    if (path) print({ path, bytes: buffer.length })
    else process.stdout.write(buffer)
  }, options)
}

async function main() {
  const { values: args, positionals: [cmd, ...rest] } = argumentsForCLI()
  if (args.version) {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    return console.log('feather ' + pkg.version)
  }
  if (!cmd || args.help) return console.log(help)
  if (cmd === 'guide') return process.stdout.write(await readFile(new URL('../GUIDE.md', import.meta.url)))
  if (!['batch', 'session', 'run', 'eval', 'snapshot', 'screenshot', 'sweep', 'pdf'].includes(cmd))
    throw new Error('Unknown command: ' + cmd + '. See feather --help')
  if (cmd !== 'sweep' && (args.sizes !== undefined || args.themes !== undefined))
    throw new Error('--sizes and --themes are for sweep')
  if (cmd === 'sweep' && (args.selector || args.type || args.quality || args.transparent || args.out === '-'))
    throw new Error('sweep writes viewport or full-page PNGs to a directory')
  if (cmd === 'sweep' && ((args.sizes && args.viewport) || (args.themes && args.dark)))
    throw new Error('Use --sizes or --viewport and --themes or --dark')
  if (cmd === 'batch' || cmd === 'session' || cmd === 'run') {
    if (args.html !== undefined || (cmd === 'run') !== !!rest.length) throw new Error('Usage: feather ' +
      (cmd === 'run' ? 'run script.mjs [...]' : cmd + ' < jobs.jsonl'))
  } else if (rest.length !== Number(args.html === undefined) + Number(cmd === 'eval'))
    throw new Error('Expected URL or --html FILE' + (cmd === 'eval' ? ' and a JS expression' : ''))
  if (args.fast && args.connect) throw new Error('--fast requires a local Chromium launch')
  if (args.shell && args.connect) throw new Error('--shell requires a local Chromium launch')
  if (args['binary-pipe'] && args.connect) throw new Error('--binary-pipe requires a local Chromium launch')
  if (args.prefetch && cmd !== 'batch') throw new Error('--prefetch is for batch jobs')
  const browser = args.connect ? await chromium.connectOverCDP(args.connect) : await chromium.launch({
    headlessShell: args.shell,
    binaryPipe: args['binary-pipe'],
    executablePath: args.executable, chromiumSandbox: !args['no-sandbox'], fast: args.fast,
  })
  const stop = async signal => {
    try { await browser.close() } finally { process.exit(signal === 'SIGINT' ? 130 : 143) }
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    await execute(browser, cmd, args, rest)
  } finally {
    await browser.close()
  }
}

main().catch(error => {
  console.error('feather:', error.message)
  process.exitCode = 1
})
