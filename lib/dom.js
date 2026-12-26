import { EventEmitter } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { duration, TimeoutError } from './connection.js'

// A deadline also covers pending evaluations (e.g. an async predicate that
// never settles). Re-evaluate in the current document after navigation.
async function poll(page, label, probe, { timeout = page.timeout, polling = 40 } = {}, action) {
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
        if (!/Execution context was destroyed|Cannot find (default )?(execution )?context|Inspected target navigated/i.test(error.message)) throw error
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
function inspect(css, index, operation, arg, polling) {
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

  const matches = index === 0 ? null : document.querySelectorAll(css)
  if (operation === 'count') return { value: matches.length }
  if (operation === 'allTextContents') return { value: Array.from(matches, el => el.textContent) }
  if (index === null && matches.length > 1) {
    throw new Error(`Locator "${css}" matched ${matches.length} elements. Use first(), last() or nth().`)
  }
  const el = matches ? Array.prototype.at.call(matches, index ?? 0) : document.querySelector(css)
  if (operation === 'detached') return el ? retry('still attached') : {}
  if (!el) return operation === 'hidden' ? {} : retry('no match')
  if (operation === 'attached') return {}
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

async function mouse(page, point, signal, { button = 'left', clickCount = 1 } = {}) {
  const dispatch = (type, options) => page.send('Input.dispatchMouseEvent', { type, ...point, ...options })
  if (clickCount === 1 && page.context().browser()._fast === true) {
    // CDP preserves command order. Queue the whole gesture before waiting for
    // the compositor to acknowledge the move, then wait for all three replies.
    signal.throwIfAborted()
    const options = { button, clickCount }
    await Promise.all([
      dispatch('mouseMoved'), dispatch('mousePressed', options), dispatch('mouseReleased', options),
    ])
    return
  }
  await dispatch('mouseMoved')
  for (let i = 1; i <= clickCount; ++i) {
    signal.throwIfAborted()
    await dispatch('mousePressed', { button, clickCount: i })
    await dispatch('mouseReleased', { button, clickCount: i })
  }
}

const keys = {
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Space: 32,
  PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38,
  ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
}
const modifiers = { Alt: 1, Control: 2, Meta: 4, Shift: 8 }

// macOS normally resolves text editing shortcuts before Chromium receives
// keydown. CDP callers need to supply those editing commands themselves.
function editingCommands(code, mask) {
  if (process.platform !== 'darwin') return
  if (mask === modifiers.Meta && code === 'KeyA') return ['selectAll']
  if (mask & ~modifiers.Shift) return
  if (code === 'Backspace') return ['deleteBackward']
  if (code === 'Delete') return ['deleteForward']
  if (code.startsWith('Arrow')) return ['move' + code.slice(5) + (mask ? 'AndModifySelection' : '')]
}

async function keypress(page, key, mask = 0) {
  if (key === '\n' || key === '\r') key = 'Enter'
  if (key === ' ') key = 'Space'
  let code = key, vk = keys[key], text = ''
  if (key === 'Enter') text = '\r'
  else if (key === 'Space') key = text = ' '
  else if ([...key].length === 1) {
    if (mask & modifiers.Shift) key = key.toUpperCase()
    text = key
    code = /[A-Za-z]/.test(key) ? 'Key' + key.toUpperCase() : /[0-9]/.test(key) ? 'Digit' + key : ''
    vk = code ? key.toUpperCase().charCodeAt(0) : 0
  } else if (!Object.hasOwn(keys, key)) throw new Error(`Unsupported key "${key}"`)
  if (mask & ~modifiers.Shift) text = ''
  const args = { key, code, windowsVirtualKeyCode: vk, modifiers: mask }
  await page.send('Input.dispatchKeyEvent', {
    ...args, type: text ? 'keyDown' : 'rawKeyDown', text, commands: editingCommands(code, mask),
  })
  await page.send('Input.dispatchKeyEvent', { ...args, type: 'keyUp' })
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
  async waitFor({ state = 'visible', timeout } = {}) {
    if (!['visible', 'hidden', 'attached', 'detached'].includes(state)) throw new Error(`Invalid state "${state}"`)
    await this.#wait(state, { timeout })
  }
  textContent(options) { return this.#wait('textContent', options) }
  innerText(options) { return this.#wait('innerText', options) }
  getAttribute(name, options) { return this.#wait('getAttribute', options, name) }
  inputValue(options) { return this.#wait('inputValue', options) }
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

  async fill(value, options) {
    if (typeof value !== 'string') throw new TypeError('Expected a string to fill')
    await this.#wait('fill', options, undefined, () => value === ''
      ? keypress(this.page, 'Backspace')
      : this.page.send('Input.insertText', { text: value }))
  }
  async type(text, { delay = 0, timeout } = {}) {
    if (typeof text !== 'string') throw new TypeError('Expected a string to type')
    duration(delay, 'delay')
    await this.#wait('type', { timeout }, undefined, async (_, signal) => {
      for (const key of text) {
        signal.throwIfAborted()
        if (delay) await sleep(delay, undefined, { signal })
        await keypress(this.page, key)
      }
    })
  }
  async press(key, options) {
    let mask = 0
    while (key.length > 1 && key.includes('+')) {
      const i = key.indexOf('+')
      const mod = key.slice(0, i)
      if (!Object.hasOwn(modifiers, mod)) throw new Error(`Unsupported modifier "${mod}"`)
      mask |= modifiers[mod]
      key = key.slice(i + 1)
    }
    await this.#wait('focus', options, undefined, () => keypress(this.page, key, mask))
  }
}

export class DomActions extends EventEmitter {
  locator(css) { return new Locator(this, css) }
  #first(css) { return new Locator(this, css, 0) }
  waitForSelector(css, options) { return this.#first(css).waitFor(options) }
  waitForFunction(predicate, arg, options) {
    return poll(this, 'function', async () => {
      const value = typeof predicate === 'string' ? await this.evaluate(predicate) : await this.evaluate(predicate, arg)
      return value ? { value } : { wait: 'predicate is falsy' }
    }, options)
  }
  click(css, options) { return this.#first(css).click(options) }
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
