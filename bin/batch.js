import { createInterface } from 'node:readline'

async function action(page, step) {
  const { timeout } = step
  if ('fill' in step) return page.fill(step.fill, step.value, { timeout })
  if ('press' in step) return page.press(step.press, step.key, { timeout })
  if ('click' in step) return page.click(step.click, { timeout })
  if ('waitForURL' in step) return page.waitForURL(step.waitForURL, { waitUntil: step.waitUntil, timeout })
  if ('waitFor' in step) return page.waitForSelector(step.waitFor, { state: step.state, timeout })
  if ('evaluate' in step) return page.evaluate(step.evaluate)
  if ('snapshot' in step) return page.snapshot(step.snapshot)
  if ('sweep' in step) return page.sweep(step.sweep)
  for (const kind of ['screenshot', 'pdf']) {
    if (kind in step) {
      const options = step[kind]
      if (!options?.path) throw new Error(kind + ' needs an output path')
      const bytes = await page[kind](options)
      return { path: options.path, bytes: bytes.length }
    }
  }
  throw new Error('Unknown action: ' + Object.keys(step).join(', '))
}

async function processLine(line, id, withPage) {
  try {
    const task = JSON.parse(line)
    if (!task || typeof task !== 'object' || Array.isArray(task)) throw new Error('Expected a job object')
    id = task.id ?? id
    const { url, html, waitUntil, actions } = task
    if (url !== undefined && html !== undefined) throw new Error('Use url or html, not both')
    if (!Array.isArray(actions) || !actions.length) throw new Error('Expected a nonempty actions array')
    const results = await withPage(async page => {
      if (html !== undefined) await page.setContent(html, { waitUntil })
      if (url !== undefined) await page.goto(url, { waitUntil })
      const output = []
      for (const [i, step] of actions.entries()) {
        try { output.push(await action(page, step)) }
        catch (error) { throw new Error(`Action ${i + 1}: ${error.message}`) }
      }
      return output
    }, task)
    return JSON.stringify({ id, ok: true, results }, (_, v) => typeof v === 'bigint' ? String(v) : v)
  } catch (error) {
    process.exitCode = 1
    return JSON.stringify({ id, ok: false, error: error.message })
  }
}

// Both streaming modes apply backpressure to input and output. Batch frees each
// context before reporting success. Session keeps a single page until EOF.
export async function stream(browser, defaults, jobs, session) {
  if (!Number.isSafeInteger(jobs) || jobs < 1 || jobs > 32)
    throw new Error('--jobs must be an integer between 1 and 32')
  if (session && jobs !== 1) throw new Error('A session runs one command at a time')
  if (session) {
    return browser.withPage(page => consume(1, async (run, task) => {
      if (task.viewport) {
        const { width, height } = page.viewportSize()
        if (width !== task.viewport.width || height !== task.viewport.height)
          await page.setViewportSize(task.viewport)
      }
      if (task.timeout !== undefined) page.setDefaultTimeout(task.timeout)
      return run(page)
    }), defaults)
  }
  return consume(jobs, (run, { id, url, html, actions, waitUntil, ...options }) =>
    browser.withPage(run, { ...defaults, ...options }))
}

async function consume(jobs, withPage) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let n = 0
  const running = new Set()
  const run = async line => {
    const result = await processLine(line, ++n, withPage)
    await new Promise(resolve => process.stdout.write(result + '\n', resolve))
  }
  for await (const line of input) {
    if (!line.trim()) continue
    const task = run(line).finally(() => running.delete(task))
    running.add(task)
    if (running.size >= jobs) await Promise.race(running)
  }
  await Promise.all(running)
}
