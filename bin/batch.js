import { duration } from '../lib/connection.js'

export const expandURL = url => url.replace(/^:(?=\d)/, 'http://localhost:')

const actionNames = new Set(['fill', 'press', 'click', 'waitForURL', 'waitFor',
  'evaluate', 'snapshot', 'sweep', 'screenshot', 'pdf'])
const isObject = value => value && typeof value === 'object' && !Array.isArray(value)

// Validate the whole action list before allocating a context or modifying a session.
function validate(step, i) {
  const fail = message => { throw new Error(`Action ${i + 1}: ${message}`) }
  if (!isObject(step)) fail('Expected an action object')
  const keys = Object.keys(step).filter(key => actionNames.has(key))
  if (!keys.length) fail('Unknown action: ' + Object.keys(step).join(', '))
  if (keys.length > 1) fail('Specify only one action per step')
  const [kind] = keys
  const value = step[kind]
  if (kind === 'screenshot' || kind === 'pdf') {
    if (typeof value?.path !== 'string' || !value.path) fail(kind + ' needs an output path')
  } else if (kind === 'snapshot' || kind === 'sweep') {
    if (value !== true && !isObject(value)) fail(kind + ' needs an options object')
  } else if (typeof value !== 'string') fail(kind + ' needs a string')
  if (kind === 'fill' && typeof step.value !== 'string') fail('fill needs a string value')
  if (kind === 'press' && typeof step.key !== 'string') fail('press needs a key')
  if (step.timeout !== undefined) duration(step.timeout, `Action ${i + 1}: timeout`)
  return kind
}

async function action(page, step, kind) {
  const { timeout } = step
  const value = step[kind]
  switch (kind) {
    case 'fill': return page.fill(value, step.value, { timeout })
    case 'press': return page.press(value, step.key, { timeout })
    case 'click': return page.click(value, { timeout })
    case 'waitForURL': return page.waitForURL(expandURL(value), { waitUntil: step.waitUntil, timeout })
    case 'waitFor': return page.waitForSelector(value, { state: step.state, timeout })
    case 'screenshot':
    case 'pdf': return { path: value.path, bytes: (await page[kind](value)).length }
    default: return page[kind](value)
  }
}

async function processLine(line, id, withPage, waits) {
  try {
    const task = JSON.parse(line)
    if (!isObject(task)) throw new Error('Expected a job object')
    id = task.id ?? id
    const { url, html, waitUntil = waits.waitUntil, actions } = task
    if (url !== undefined && html !== undefined) throw new Error('Use url or html, not both')
    if (url !== undefined && typeof url !== 'string') throw new Error('Expected a URL string')
    if (html !== undefined && typeof html !== 'string') throw new Error('Expected an HTML string')
    if (task.timeout !== undefined) duration(task.timeout)
    if (!Array.isArray(actions) || !actions.length) throw new Error('Expected a nonempty actions array')
    const kinds = actions.map(validate)
    const results = await withPage(async page => {
      if (html !== undefined) await page.setContent(html, { waitUntil })
      if (url !== undefined) await page.goto(expandURL(url), { waitUntil })
      if ((url !== undefined || html !== undefined) && waits.waitFor) await page.waitForSelector(waits.waitFor)
      const output = []
      for (const [i, step] of actions.entries()) {
        try {
          const result = await action(page, step, kinds[i])
          output.push(typeof result === 'bigint' ? String(result) : result)
        } catch (error) { throw new Error(`Action ${i + 1}: ${error.message}`) }
      }
      return output
    }, task)
    return JSON.stringify({ id, ok: true, results })
  } catch (error) {
    process.exitCode = 1
    return JSON.stringify({ id, ok: false, error: error.message })
  }
}

// Both streaming modes apply backpressure to input and output. Batch frees each
// context before reporting success. Session keeps a single page until EOF.
export async function stream(browser, defaults, jobs, session, waits = {}) {
  if (!Number.isSafeInteger(jobs) || jobs < 1 || jobs > 32)
    throw new Error('--jobs must be an integer between 1 and 32')
  if (session && jobs !== 1) throw new Error('A session runs one command at a time')
  if (session) {
    return browser.withPage(page => consume(1, waits, async (run, task) => {
      if (task.viewport) {
        const { width, height } = page.viewportSize()
        if (width !== task.viewport.width || height !== task.viewport.height)
          await page.setViewportSize(task.viewport)
      }
      if (task.timeout !== undefined) page.setDefaultTimeout(task.timeout)
      return run(page)
    }), defaults)
  }
  return consume(jobs, waits, (run, { id, url, html, actions, waitUntil, ...options }) =>
    browser.withPage(run, { ...defaults, ...options }))
}

// Split each UTF-8 chunk only once. The generator pauses when all workers
// are busy, keeping large HTML jobs in the input pipe until there's room.
async function* requests() {
  let tail = '', id = 0
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    const lines = chunk.split(/[\r\n]/)
    lines[0] = tail + lines[0]
    tail = lines.pop()
    for (const line of lines) if (line.trim()) yield { line, id: ++id }
  }
  if (tail.trim()) yield { line: tail, id: ++id }
}

async function consume(jobs, waits, withPage) {
  const input = requests()
  let failure
  const stop = error => {
    failure ??= error
    process.stdin.destroy()
  }
  // A fixed set of workers avoids retaining a Promise.race handler per
  // completed line on long-running jobs. Each holds at most one reply.
  const worker = async () => {
    for await (const { line, id } of input) {
      if (failure) return
      const result = await processLine(line, id, withPage, waits)
      if (failure) return
      await new Promise(resolve => process.stdout.write(result + '\n', resolve))
    }
  }
  process.stdout.on('error', stop)
  try {
    await Promise.all(Array.from({ length: jobs }, () => worker().catch(stop)))
    if (failure) throw failure
  } finally {
    process.stdout.off('error', stop)
  }
}
