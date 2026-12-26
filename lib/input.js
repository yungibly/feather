import { setTimeout as sleep } from 'node:timers/promises'
import { duration } from './connection.js'

const keys = {
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Space: 32,
  PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38,
  ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
}
const modifiers = { Alt: 1, Control: 2, Meta: 4, Shift: 8 }
const symbols = ["1234567890-=[]\\;',./`", '!@#$%^&*()_+{}|:"<>?~']
const punctuation = ['Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash', 'Semicolon',
  'Quote', 'Comma', 'Period', 'Slash', 'Backquote']
const virtualCodes = [189, 187, 219, 221, 220, 186, 222, 188, 190, 191, 192]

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

async function keypress(page, key, mask = 0, phase = 'press') {
  if (key === '\n' || key === '\r') key = 'Enter'
  if (key === ' ') key = 'Space'
  let code = key, vk = keys[key], text = ''
  if (key === 'Enter') text = '\r'
  else if (key === 'Space') key = text = ' '
  else if (Object.hasOwn(modifiers, key)) {
    code = key + 'Left'
    vk = { Alt: 18, Control: 17, Meta: 91, Shift: 16 }[key]
  } else if ([...key].length === 1) {
    const position = Math.max(symbols[0].indexOf(key), symbols[1].indexOf(key))
    if (mask & modifiers.Shift) key = position < 0 ? key.toUpperCase() : symbols[1][position]
    text = key
    if (position >= 10) {
      code = punctuation[position - 10]
      vk = virtualCodes[position - 10]
    } else if (position >= 0) {
      code = 'Digit' + symbols[0][position]
      vk = symbols[0].charCodeAt(position)
    } else {
      code = /^[A-Za-z]$/.test(key) ? 'Key' + key.toUpperCase() : ''
      vk = code ? key.toUpperCase().charCodeAt(0) : 0
    }
  } else if (!Object.hasOwn(keys, key)) throw new Error(`Unsupported key "${key}"`)
  if (mask & ~modifiers.Shift) text = ''
  const args = { key, code, windowsVirtualKeyCode: vk, modifiers: mask }
  const send = params => page.send('Input.dispatchKeyEvent', { ...args, ...params })
  const down = () => send({ type: text ? 'keyDown' : 'rawKeyDown', text, commands: editingCommands(code, mask) })
  const up = () => send({ type: 'keyUp' })
  if (phase === 'down') return down()
  if (phase === 'up') return up()
  if (page.context().browser()._fast) {
    await Promise.all([down(), up()])
  } else {
    await down()
    await up()
  }
}

// Queue small groups in wire order. Keep at most 32 protocol requests
// pending and recheck cancellation between groups, even for megabyte inputs.
export class Keyboard {
  #page
  #mask = 0
  constructor(page) { this.#page = page }
  get modifiers() { return this.#mask }

  async down(key) {
    const flag = Object.hasOwn(modifiers, key) ? modifiers[key] : 0
    this.#mask |= flag
    await keypress(this.#page, key, this.#mask, 'down')
  }
  async up(key) {
    if (Object.hasOwn(modifiers, key)) this.#mask &= ~modifiers[key]
    await keypress(this.#page, key, this.#mask, 'up')
  }
  async press(key, { delay = 0, signal = this.#page.signal } = {}) {
    signal.throwIfAborted()
    duration(delay, 'delay')
    if (!key || typeof key !== 'string') throw new TypeError('Expected a key')
    const held = []
    // down/up capture the current mask before sending. A single shortcut
    // can queue all its events in order, including reverse-order releases.
    const pending = !delay && key.includes('+') && this.#page.context().browser()._fast ? [] : null
    try {
      while (key.length > 1 && key.includes('+')) {
        const i = key.indexOf('+')
        const name = key.slice(0, i)
        const mod = name === 'ControlOrMeta' ? (process.platform === 'darwin' ? 'Meta' : 'Control') : name
        if (!Object.hasOwn(modifiers, mod)) throw new Error(`Unsupported modifier "${mod}"`)
        if (!(modifiers[mod] & this.#mask)) {
          if (pending) pending.push(this.down(mod))
          else await this.down(mod)
          held.push(mod)
        }
        key = key.slice(i + 1)
      }
      if (pending) pending.push(keypress(this.#page, key, this.#mask))
      else if (!delay) await keypress(this.#page, key, this.#mask)
      else {
        await this.down(key)
        try { await sleep(delay, undefined, { signal }) }
        finally { await this.up(key) }
      }
    } finally {
      for (const mod of held.reverse()) {
        if (pending) pending.push(this.up(mod))
        else await this.up(mod)
      }
      if (pending) await Promise.all(pending)
    }
  }
  async type(text, { delay = 0, signal = this.#page.signal } = {}) {
    duration(delay, 'delay')
    if (typeof text !== 'string') throw new TypeError('Expected a string to type')
    const grouped = !delay && this.#page.context().browser()._fast
    const pending = []
    for (const key of text) {
      signal.throwIfAborted()
      if (delay) await sleep(delay, undefined, { signal })
      const action = keypress(this.#page, key, this.#mask)
      if (!grouped) await action
      else {
        pending.push(action)
        if (pending.length === 16) {
          await Promise.all(pending)
          pending.length = 0
        }
      }
    }
    if (pending.length) await Promise.all(pending)
  }
  async insertText(text) { await this.#page.send('Input.insertText', { text }) }
}

const bits = { left: 1, right: 2, middle: 4 }
export class Mouse {
  #page
  #x = 0
  #y = 0
  #buttons = 0
  constructor(page) { this.#page = page }
  async #dispatch(type, params) {
    await this.#page.send('Input.dispatchMouseEvent', {
      type, x: this.#x, y: this.#y, buttons: this.#buttons, modifiers: this.#page.keyboard.modifiers, ...params,
    })
  }
  async move(x, y, { steps = 1, signal = this.#page.signal } = {}) {
    if (!Number.isSafeInteger(steps) || steps < 1 || !Number.isFinite(x) || !Number.isFinite(y))
      throw new RangeError('Expected finite coordinates and a positive step count')
    const fromX = this.#x, fromY = this.#y
    for (let i = 1; i <= steps; i++) {
      signal.throwIfAborted()
      this.#x = fromX + (x - fromX) * i / steps
      this.#y = fromY + (y - fromY) * i / steps
      await this.#dispatch('mouseMoved')
    }
  }
  async down({ button = 'left', clickCount = 1 } = {}) {
    if (!Object.hasOwn(bits, button)) throw new RangeError('Invalid mouse button')
    if (!Number.isSafeInteger(clickCount) || clickCount < 1) throw new RangeError('Invalid click count')
    this.#buttons |= bits[button]
    await this.#dispatch('mousePressed', { button, clickCount })
  }
  async up({ button = 'left', clickCount = 1 } = {}) {
    if (!Object.hasOwn(bits, button)) throw new RangeError('Invalid mouse button')
    if (!Number.isSafeInteger(clickCount) || clickCount < 1) throw new RangeError('Invalid click count')
    this.#buttons &= ~bits[button]
    await this.#dispatch('mouseReleased', { button, clickCount })
  }
  async click(x, y, { button = 'left', clickCount = 1, delay = 0, steps = 1, signal = this.#page.signal } = {}) {
    duration(delay, 'delay')
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new RangeError('Expected finite coordinates')
    if (!Number.isSafeInteger(clickCount) || clickCount < 1) throw new RangeError('Invalid click count')
    if (!Object.hasOwn(bits, button)) throw new RangeError('Invalid mouse button')
    signal.throwIfAborted()
    if (!delay && steps === 1 && clickCount <= 2 && this.#page.context().browser()._fast) {
      // One complete gesture in wire order. Larger sequences still have
      // cancellation points between clicks and cannot grow this queue.
      const pending = [this.move(x, y), this.down({ button }), this.up({ button })]
      if (clickCount === 2) pending.push(this.down({ button, clickCount }), this.up({ button, clickCount }))
      await Promise.all(pending)
      return
    }
    await this.move(x, y, { steps, signal })
    for (let i = 1; i <= clickCount; i++) {
      signal.throwIfAborted()
      await this.down({ button, clickCount: i })
      try { if (delay) await sleep(delay, undefined, { signal }) }
      finally { await this.up({ button, clickCount: i }) }
    }
  }
  dblclick(x, y, options) { return this.click(x, y, { ...options, clickCount: 2 }) }
  wheel(deltaX, deltaY) { return this.#dispatch('mouseWheel', { deltaX, deltaY }) }
}
