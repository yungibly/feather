import { duration } from '../lib/connection.js'
import { validSelectors } from '../lib/inspect.js'

export const expandURL = url => url.replace(/^:(?=\d)/, 'http://localhost:')

const actionNames = new Set(['fill', 'type', 'press', 'click', 'dblclick', 'hover', 'focus',
  'check', 'uncheck', 'selectOption', 'textContent', 'innerText', 'getAttribute', 'inputValue',
  'isVisible', 'isChecked', 'waitForURL', 'waitFor', 'inspect', 'evaluate', 'snapshot', 'sweep', 'screenshot', 'pdf'])
const isObject = value => value && typeof value === 'object' && !Array.isArray(value)
const loadStates = new Set(['load', 'domcontentloaded', 'networkidle', 'commit'])
const option = v => typeof v === 'string' || (isObject(v) && Object.keys(v).length > 0 &&
  Object.entries(v).every(([k, x]) => k === 'index' ? Number.isSafeInteger(x) && x >= 0
    : (k === 'value' || k === 'label') && typeof x === 'string'))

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
    if (kind === 'snapshot' && value.maxChars !== undefined &&
        (!Number.isSafeInteger(value.maxChars) || value.maxChars < 1)) fail('maxChars must be a positive integer')
  } else if (kind === 'inspect') {
    if (!validSelectors(value)) fail('inspect needs a nonempty array of CSS selectors')
  } else if (typeof value !== 'string') fail(kind + ' needs a string')
  else if (kind !== 'evaluate' && kind !== 'waitForURL' && !value.trim()) fail(kind + ' needs a nonempty selector')
  if ((kind === 'fill' || kind === 'type') && typeof step.value !== 'string') fail(kind + ' needs a string value')
  if (kind === 'type' && step.delay !== undefined) duration(step.delay, `Action ${i + 1}: delay`)
  if (kind === 'selectOption' && !(Array.isArray(step.value) ? step.value.every(option) : option(step.value)))
    fail('selectOption needs a string, an option with value, label or index, or an array of options')
  if (kind === 'getAttribute' && typeof step.name !== 'string') fail('getAttribute needs a name')
  if (kind === 'press' && (typeof step.key !== 'string' || !step.key.length)) fail('press needs a key')
  if (kind === 'waitFor' && step.state !== undefined && !['attached', 'detached', 'visible', 'hidden'].includes(step.state))
    fail('Invalid state "' + step.state + '"')
  if (kind === 'waitForURL' && step.waitUntil !== undefined && !loadStates.has(step.waitUntil))
    fail('Invalid load state: ' + step.waitUntil)
  if (step.timeout !== undefined) duration(step.timeout, `Action ${i + 1}: timeout`)
  return kind
}

async function action(page, step, kind) {
  const { timeout } = step
  const value = step[kind]
  switch (kind) {
    case 'fill':
    case 'selectOption': return page[kind](value, step.value, { timeout })
    case 'type': return page.type(value, step.value, { delay: step.delay, timeout })
    case 'press': return page.press(value, step.key, { timeout })
    case 'getAttribute': return page.getAttribute(value, step.name, { timeout })
    case 'waitForURL': return page.waitForURL(expandURL(value), { waitUntil: step.waitUntil, timeout })
    case 'waitFor': return page.waitForSelector(value, { state: step.state, timeout })
    case 'screenshot':
    case 'pdf': return { path: value.path, bytes: (await page[kind](value)).length }
    case 'inspect':
    case 'evaluate':
    case 'snapshot':
    case 'sweep': return page[kind](value)
    default: return page[kind](value, { timeout })
  }
}

// Runtime.enable replays buffered messages. Start listening after its reply
// and detach at the job boundary, including on failed session commands.
async function observe(page, data) {
  const pending = new Map()
  const short = s => s?.length > 512 ? s.slice(0, 511) + '…' : s
  const add = (list, value) => {
    if (list.length < 20) list.push(value)
    else data.omitted++
  }
  function event(method, p) {
    switch (method) {
      case 'Runtime.consoleAPICalled': {
        const text = p.args.map(a => a.description ?? a.unserializableValue ?? String(a.value)).join(' ')
        add(data.console, { type: p.type, text: short(text) })
        break
      }
      case 'Runtime.exceptionThrown': {
        const { exception, text } = p.exceptionDetails
        add(data.pageErrors, short(exception?.description ?? String(exception?.value ?? text)))
        break
      }
      case 'Network.requestWillBeSent':
        if (pending.size >= 128) pending.delete(pending.keys().next().value)
        pending.set(p.requestId, short(p.request.url))
        if (p.type === 'Document' && p.frameId === page.targetId) data.status = null
        break
      case 'Network.responseReceived': {
        const { status, url } = p.response
        if (p.type === 'Document' && p.frameId === page.targetId) data.status = status
        if (status >= 400) add(data.failedRequests, { status, url: short(url) })
        break
      }
      case 'Network.loadingFailed':
        if (!p.canceled) add(data.failedRequests, { url: pending.get(p.requestId) ?? null, error: short(p.errorText) })
        pending.delete(p.requestId)
        break
      case 'Network.loadingFinished': pending.delete(p.requestId)
    }
  }
  await page.send('Runtime.enable')
  page.on('cdp', event)
  return async () => {
    page.off('cdp', event)
    data.url = short(page.url())
    // Chromium otherwise resends up to a thousand earlier log entries and
    // exceptions each time a session requests diagnostics.
    await Promise.allSettled([page.send('Runtime.discardConsoleEntries'), page.send('Runtime.disable')])
  }
}

async function processLine(line, id, withPage, waits) {
  let diagnostics
  try {
    const task = JSON.parse(line)
    if (!isObject(task)) throw new Error('Expected a job object')
    id = task.id ?? id
    const { url, html, waitUntil = waits.waitUntil, actions } = task
    if (url !== undefined && html !== undefined) throw new Error('Use url or html, not both')
    if (url !== undefined && typeof url !== 'string') throw new Error('Expected a URL string')
    if (html !== undefined && typeof html !== 'string') throw new Error('Expected an HTML string')
    if ((url !== undefined || html !== undefined) && waitUntil !== undefined && !loadStates.has(waitUntil))
      throw new Error('Invalid load state: ' + waitUntil)
    if (task.diagnostics !== undefined && typeof task.diagnostics !== 'boolean') throw new Error('Expected boolean diagnostics')
    if (task.timeout !== undefined) duration(task.timeout)
    if (!Array.isArray(actions) || !actions.length) throw new Error('Expected a nonempty actions array')
    const kinds = actions.map(validate)
    const results = await withPage(async page => {
      let finish
      if (task.diagnostics) {
        diagnostics = { status: null, console: [], pageErrors: [], failedRequests: [], omitted: 0 }
        finish = await observe(page, diagnostics)
      }
      try {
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
      } finally {
        if (finish) await finish()
      }
    }, task)
    return JSON.stringify({ id, ok: true, results, diagnostics })
  } catch (error) {
    process.exitCode = 1
    return JSON.stringify({ id, ok: false, error: error.message, diagnostics })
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
  return consume(jobs, waits, (run, { id, url, html, actions, waitUntil, diagnostics, ...options }) =>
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
