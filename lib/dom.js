import { EventEmitter } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { duration, TimeoutError } from './connection.js'
import { Keyboard, Mouse } from './input.js'
import { selectAll, selector, extended, matches } from './selectors.js'
import { inspect as inspectElements, validSelectors } from './inspect.js'

// A deadline also covers pending evaluations (e.g. an async predicate that
// never settles). Re-evaluate in the current document after navigation.
async function poll(page, label, probe, { timeout = page.timeout, polling = 40 } = {}, action, retryNavigation = true) {
  duration(timeout)
  if (!duration(polling, 'polling')) throw new RangeError('Polling interval must be positive')
  const { signal } = page
  signal.throwIfAborted()
  const stop = new AbortController()
  let timer, abort, reason
  const deadline = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (timeout) timer = setTimeout(() => {
      reject(new TimeoutError(`Waiting for ${label}${reason ? ' (' + reason + ')' : ''}`, timeout))
    }, timeout)
  })
  async function loop() {
    let rapid = 0
    while (!stop.signal.aborted) {
      const started = performance.now()
      let result
      try {
        // Return the first failure immediately so even short deadlines explain it.
        result = await probe(reason ? polling : 0)
      } catch (error) {
        if (!retryNavigation || !/Execution context was destroyed|Cannot find (default )?(execution )?context|Inspected target navigated/i.test(error.message)) throw error
        result = { wait: 'navigation in progress' }
      }
      reason = result.wait
      // Never retry input after dispatch. Navigation can be its intended effect.
      if (!reason && !stop.signal.aborted) return action ? action(result.value, stop.signal) : result.value
      let delay = polling
      if (result.recheck) {
        // Recheck promptly, then limit sustained mutation traffic to about one
        // probe per frame. A quiet interval restores immediate retries.
        const elapsed = performance.now() - started
        rapid = elapsed >= polling ? 0 : rapid + 1
        delay = rapid <= 3 ? 0 : Math.min(16, polling) - elapsed
      }
      if (delay > 0) await sleep(delay, undefined, { signal: stop.signal })
    }
  }
  try {
    return await Promise.race([deadline, loop()])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    stop.abort()
  }
}

// Runs entirely in Chromium. A probe does the lookup and readiness checks in
// one round trip, without retaining remote element handles between attempts.
function inspect(css, index, operation, arg, polling, select) {
  // Subscribe in the same task as the failed lookup to avoid missing a change.
  // Retry on a timer too, since CSS animations need not mutate the DOM.
  function retry(wait) {
    const result = { wait, recheck: true }
    if (!polling) return result
    return new Promise(resolve => {
      const observer = new MutationObserver(wake)
      // A page may have replaced setTimeout with a paused testing clock.
      const timer = AbortSignal.timeout(polling)
      timer.addEventListener('abort', wake)
      function wake() {
        timer.removeEventListener('abort', wake)
        observer.disconnect()
        resolve(result)
      }
      observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
    })
  }

  const matches = select ? select(css) : index === 0 ? null : document.querySelectorAll(css)
  if (operation === 'count') return { value: matches.length }
  if (operation === 'allTextContents') return { value: Array.from(matches, el => el.textContent) }
  if (index === null && matches.length > 1) {
    throw new Error(`Locator "${css}" matched ${matches.length} elements. Use first(), last() or nth().`)
  }
  const el = matches ? Array.prototype.at.call(matches, index ?? 0) : document.querySelector(css)
  if (operation === 'detached') return el ? retry('still attached') : {}
  if (!el) return operation === 'hidden' ? {} : retry('no match')
  if (operation === 'attached') return {}
  if (operation === 'boundingBox') {
    const { x, y, width, height } = el.getBoundingClientRect()
    return { value: width && height && getComputedStyle(el).visibility === 'visible' ? { x, y, width, height } : null }
  }
  if (operation === 'isEnabled') return { value: !el.matches(':disabled') && !el.closest('[aria-disabled=true], [inert]') }
  if (operation === 'textContent' || operation === 'innerText') return { value: el[operation] }
  if (operation === 'getAttribute') return { value: el.getAttribute(arg) }
  if (operation === 'inputValue') {
    if (!el.matches('input, textarea, select')) throw new Error('Expected an input, textarea or select')
    return { value: el.value }
  }
  if (operation === 'isChecked' || operation === 'setChecked') {
    if (!el.matches('input[type=checkbox], input[type=radio]')) throw new Error('Expected a checkbox or radio button')
    if (operation === 'isChecked') return { value: el.checked }
    if (arg === el.checked) return {}
    if (el.type === 'radio' && !arg) throw new Error('Cannot uncheck a radio button')
  }
  const size = el.getBoundingClientRect()
  const visible = size.width > 0 && size.height > 0 && getComputedStyle(el).visibility === 'visible'
  if (operation === 'hidden') return visible ? retry('still visible') : {}
  if (!visible) return retry('hidden')
  if (operation === 'visible') return {}
  if (operation !== 'hover' && (el.matches(':disabled') || el.closest('[aria-disabled=true], [inert]'))) {
    return retry('disabled')
  }
  if (operation === 'selectOption') {
    if (el.localName !== 'select') throw new Error('Expected a select element')
    const options = Array.from(el.options)
    const wanted = arg.map(q => options.find((o, i) => typeof q === 'string'
      ? o.value === q || o.label === q
      : (q.index === undefined || q.index === i) &&
        (q.value === undefined || q.value === o.value) && (q.label === undefined || q.label === o.label)))
    if (wanted.includes(undefined)) return retry('option missing')
    el.selectedIndex = -1
    for (const option of wanted) {
      option.selected = true
      if (!el.multiple) break
    }
    const value = Array.from(el.selectedOptions, o => o.value)
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { value }
  }

  if (operation === 'fill' || operation === 'type' || operation === 'focus') {
    if (operation !== 'focus') {
      if (el.readOnly) return retry('read-only')
      if (!el.isContentEditable && el.localName !== 'textarea' &&
          !(el.localName === 'input' && /^(text|search|email|tel|url|password|number)$/.test(el.type))) {
        throw new Error(`Expected an editable text field for "${css}"`)
      }
    }
    el.focus()
    if (document.activeElement !== el) return retry('cannot focus')
    if (operation === 'fill') {
      if (el.isContentEditable) getSelection().selectAllChildren(el)
      else el.select()
    }
    return {}
  }

  // Hit-test the visible portion of the element. Don't dispatch to overlays.
  function point() {
    const r = el.getBoundingClientRect()
    const x = (Math.max(r.left, 0) + Math.min(innerWidth, r.right)) / 2
    const y = (Math.max(r.top, 0) + Math.min(innerHeight, r.bottom)) / 2
    if (el.contains(document.elementFromPoint(x, y))) return { x, y }
  }
  let value = point()
  if (!value) {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    value = point()
  }
  return value ? { value } : retry('outside the viewport or covered')
}

function mouse(page, { x, y }, signal, options) {
  if (options?.clickCount === 0) return page.mouse.move(x, y)
  return page.mouse.click(x, y, { ...options, signal })
}

function argument(value) {
  if (value === undefined) return 'undefined'
  const json = JSON.stringify(value)
  if (json === undefined) throw new TypeError('Expected a JSON-serializable argument')
  return 'JSON.parse(' + JSON.stringify(json) + ')'
}

export class Locator {
  constructor(page, css, index = null) {
    if (typeof css !== 'string') throw new TypeError('Expected a CSS selector string')
    this.page = page
    this.css = css
    this.index = index
  }

  first() { return this.nth(0) }
  last() { return this.nth(-1) }
  nth(index) {
    if (!Number.isInteger(index)) throw new TypeError('Expected an integer index')
    return new Locator(this.page, this.css, index)
  }

  #probe(operation, arg, polling) {
    if (extended(this.css)) {
      const args = [this.css, this.index, operation, arg, polling]
      return this.page.evaluate(`(${inspect})(...${JSON.stringify(args)},${selectAll})`)
    }
    return this.page.evaluate(inspect, this.css, this.index, operation, arg, polling)
  }
  #wait(operation, options, arg, action) {
    return poll(this.page, `${operation} "${this.css}"`, polling => this.#probe(operation, arg, polling), options, action)
  }

  async count() {
    if (this.index !== null) return (await this.#probe('attached')).wait ? 0 : 1
    return (await this.#probe('count')).value
  }
  async allTextContents() {
    if (this.index === null) return (await this.#probe('allTextContents')).value
    const result = await this.#probe('textContent')
    return result.wait ? [] : [result.value]
  }
  async isVisible() { return !(await this.#probe('visible')).wait }
  async isHidden() { return !await this.isVisible() }
  isEnabled(options) { return this.#wait('isEnabled', options) }
  async isDisabled(options) { return !await this.isEnabled(options) }
  boundingBox(options) { return this.#wait('boundingBox', options) }
  screenshot(options) { return this.page.screenshot({ ...options, selector: this }) }

  // Wait and evaluate in one renderer task. The callback receives the
  // current node, never a stale handle from a previous protocol request.
  async evaluate(fn, arg, options) {
    if (typeof fn !== 'function') throw new TypeError('Expected a function')
    const source = `(async (all, i, arg) => {
      if (i === null && all.length > 1) throw new Error("Locator matched " + all.length + " elements")
      const el = Array.prototype.at.call(all, i ?? 0)
      return el ? { value: await (${fn})(el, arg) } : { wait: "no match" }
    })(${matches(this.css)},${this.index},${argument(arg)})`
    return poll(this.page, this.css, () => this.page.evaluate(source), options, undefined, false)
  }
  async evaluateAll(fn, arg) {
    if (typeof fn !== 'function') throw new TypeError('Expected a function')
    const all = `Array.from(${matches(this.css)})`
    const list = this.index === null ? all : `[${all}.at(${this.index})].filter(Boolean)`
    return this.page.evaluate(`(${fn})(${list},${argument(arg)})`)
  }
  async waitFor({ state = 'visible', timeout } = {}) {
    if (!['visible', 'hidden', 'attached', 'detached'].includes(state)) throw new Error(`Invalid state "${state}"`)
    await this.#wait(state, { timeout })
  }
  textContent(options) { return this.#wait('textContent', options) }
  innerText(options) { return this.#wait('innerText', options) }
  getAttribute(name, options) { return this.#wait('getAttribute', options, name) }
  inputValue(options) { return this.#wait('inputValue', options) }
  async selectOption(value, options) {
    const items = Array.isArray(value) ? value : [value]
    for (const v of items) {
      if (typeof v === 'string') continue
      if (!v || typeof v !== 'object' || !Object.keys(v).length ||
          Object.keys(v).some(k => k === 'index' ? !Number.isSafeInteger(v.index) || v.index < 0
            : !['label', 'value'].includes(k) || typeof v[k] !== 'string'))
        throw new TypeError('Expected a string or an option with value, label or index')
    }
    return this.#wait('selectOption', options, items)
  }
  isChecked(options) { return this.#wait('isChecked', options) }
  focus(options) { return this.#wait('focus', options) }

  hover(options) {
    return this.#wait('hover', options, undefined, (point, signal) => mouse(this.page, point, signal, { clickCount: 0 }))
  }
  async click(options = {}) {
    const { button = 'left', clickCount = 1 } = options
    if (!['left', 'right', 'middle'].includes(button)) throw new RangeError('Invalid mouse button')
    if (!Number.isSafeInteger(clickCount) || clickCount < 1) throw new RangeError('Invalid click count')
    await this.#wait('click', options, undefined, (point, signal) => mouse(this.page, point, signal, options))
  }
  #setChecked(checked, options) {
    return this.#wait('setChecked', options, checked, async (point, signal) => {
      if (!point) return
      await mouse(this.page, point, signal)
      if ((await this.#probe('isChecked')).value !== checked) throw new Error(`Click did not change "${this.css}" as requested`)
    })
  }
  check(options) { return this.#setChecked(true, options) }
  uncheck(options) { return this.#setChecked(false, options) }
  dblclick(options) { return this.click({ ...options, clickCount: 2 }) }
  clear(options) { return this.fill('', options) }
  pressSequentially(text, options) { return this.type(text, options) }

  async fill(value, options) {
    if (typeof value !== 'string') throw new TypeError('Expected a string to fill')
    await this.#wait('fill', options, undefined, () => value === ''
      ? this.page.keyboard.press('Backspace')
      : this.page.send('Input.insertText', { text: value }))
  }
  async type(text, { delay = 0, timeout } = {}) {
    if (typeof text !== 'string') throw new TypeError('Expected a string to type')
    duration(delay, 'delay')
    await this.#wait('type', { timeout }, undefined, (_, signal) => this.page.keyboard.type(text, { delay, signal }))
  }
  async press(key, options) {
    await this.#wait('focus', options, undefined, (_, signal) => this.page.keyboard.press(key, { delay: options?.delay, signal }))
  }
}

export class DomActions extends EventEmitter {
  #keyboard
  #mouse
  get keyboard() { return this.#keyboard ??= new Keyboard(this) }
  get mouse() { return this.#mouse ??= new Mouse(this) }
  locator(css) { return new Locator(this, css) }
  async inspect(selectors) {
    if (!validSelectors(selectors)) throw new TypeError('inspect needs a nonempty array of CSS selectors')
    return this.evaluate(inspectElements, selectors)
  }
  getByRole(role, options = {}) { return this.locator(selector('role', options.name, options, role)) }
  getByText(text, options) { return this.locator(selector('text', text, options)) }
  getByLabel(text, options) { return this.locator(selector('label', text, options)) }
  getByPlaceholder(text, options) { return this.locator(selector('placeholder', text, options)) }
  getByAltText(text, options) { return this.locator(selector('alt', text, options)) }
  getByTitle(text, options) { return this.locator(selector('title', text, options)) }
  getByTestId(id) { return this.locator(selector('data-testid', id, { exact: true })) }
  #first(css) { return new Locator(this, css, 0) }
  waitForSelector(css, options) { return this.#first(css).waitFor(options) }
  waitForFunction(predicate, arg, options) {
    return poll(this, 'function', async () => {
      const value = typeof predicate === 'string' ? await this.evaluate(predicate) : await this.evaluate(predicate, arg)
      return value ? { value } : { wait: 'predicate is falsy' }
    }, options)
  }
  click(css, options) { return this.#first(css).click(options) }
  dblclick(css, options) { return this.#first(css).dblclick(options) }
  selectOption(css, value, options) { return this.#first(css).selectOption(value, options) }
  hover(css, options) { return this.#first(css).hover(options) }
  fill(css, value, options) { return this.#first(css).fill(value, options) }
  press(css, key, options) { return this.#first(css).press(key, options) }
  type(css, text, options) { return this.#first(css).type(text, options) }
  focus(css, options) { return this.#first(css).focus(options) }
  check(css, options) { return this.#first(css).check(options) }
  uncheck(css, options) { return this.#first(css).uncheck(options) }
  textContent(css, options) { return this.#first(css).textContent(options) }
  innerText(css, options) { return this.#first(css).innerText(options) }
  getAttribute(css, name, options) { return this.#first(css).getAttribute(name, options) }
  inputValue(css, options) { return this.#first(css).inputValue(options) }
  isVisible(css) { return this.#first(css).isVisible() }
  isChecked(css, options) { return this.#first(css).isChecked(options) }
}
