import { DomActions } from './dom.js'
import { screenshot, pdf } from './capture.js'
import { duration, TimeoutError } from './connection.js'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

const states = { load: 'load', domcontentloaded: 'DOMContentLoaded', networkidle: 'networkIdle', commit: 'commit' }

function loadState(name) {
  if (!Object.hasOwn(states, name)) throw new Error('Invalid load state: ' + name)
  return states[name]
}

// Functions cross the process boundary as source. Arguments are data, never
// interpolated as raw source. Use JSON.parse for objects with e.g. "__proto__".
function expression(fn, args) {
  if (typeof fn === 'string' && !args.length) return fn
  if (typeof fn !== 'function') throw new TypeError('Expected a function or a JavaScript string without arguments')
  const values = args.map(v => {
    if (v === undefined) return 'undefined'
    if (typeof v === 'bigint') return v + 'n'
    if (typeof v === 'number') return Object.is(v, -0) ? '-0' : String(v)
    const json = JSON.stringify(v)
    if (json === undefined) throw new TypeError('Expected JSON-serializable arguments')
    return typeof v === 'object' ? `JSON.parse(${JSON.stringify(json)})` : json
  })
  return `(${fn})(${values.join(',')})`
}

function pageError(details) {
  return new Error(details.exception?.description || details.exception?.value || details.text)
}

export class Page extends DomActions {
  #controller = new AbortController()
  #context
  #ownsContext
  #closing
  #frame
  #loader
  #response
  #url = 'about:blank'
  #baseURL
  #mobile
  #viewport
  #states = new Set()
  #waiters = new Set()
  #generation = 0
  _captureRevision = 0

  constructor(context, targetId, sessionId, ownsContext) {
    super()
    this.#context = context
    this.#ownsContext = ownsContext
    this.#frame = this.targetId = targetId
    this.sessionId = sessionId
    this.signal = this.#controller.signal
  }

  async _initialize(options) {
    await this._adopt(options, true)

    // Runtime.enable retains console objects. Don't pay that cost unless observed.
    const enable = name => {
      if (name !== 'console' && name !== 'pageerror') return
      this.off('newListener', enable)
      this.send('Runtime.enable').catch(() => {})
    }
    this.on('newListener', enable)
  }

  // Called before the first job on a fresh or prefetched target. A spare
  // already has the standard CDP domains and a provisional desktop viewport.
  async _adopt({ viewport = { width: 1280, height: 720 }, deviceScaleFactor = 1,
    isMobile = false, hasTouch = isMobile, baseURL, timeout = 10000, colorScheme,
    userAgent, locale, timezoneId, extraHTTPHeaders }, initialize = false) {
    const resize = isMobile !== this.#mobile || deviceScaleFactor !== this.deviceScaleFactor
    this.#baseURL = baseURL
    this.#mobile = isMobile
    this._colorScheme = colorScheme
    this.setDefaultTimeout(timeout)
    if (!Number.isFinite(deviceScaleFactor) || deviceScaleFactor <= 0) throw new RangeError('Invalid deviceScaleFactor')
    this.deviceScaleFactor = deviceScaleFactor
    if (locale && !userAgent) userAgent = this.#context.browser()._userAgent
    const setup = initialize ? [
      this.send('Page.enable'), this.send('Page.setLifecycleEventsEnabled', { enabled: true }),
      this.send('Network.enable'),
    ] : []
    if (resize || !isDeepStrictEqual(this.#viewport, viewport)) setup.push(this.setViewportSize(viewport))
    if (extraHTTPHeaders) setup.push(this.send('Network.setExtraHTTPHeaders', { headers: extraHTTPHeaders }))
    if (userAgent) setup.push(this.send('Emulation.setUserAgentOverride', { userAgent, acceptLanguage: locale }))
    if (locale) setup.push(this.send('Emulation.setLocaleOverride', { locale }))
    if (timezoneId) setup.push(this.send('Emulation.setTimezoneOverride', { timezoneId }))
    if (colorScheme) setup.push(this.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: colorScheme }],
    }))
    if (setup.length) await Promise.all(setup)
    if (hasTouch) await this.#enableTouch()
  }

  // Initial device metrics can replace the renderer's pointer preferences.
  // Set touch afterwards and check the blank document before exposing it.
  // Runtime.evaluate without userGesture keeps user activation untouched.
  async #enableTouch() {
    for (const wait of [0, 16, 48]) {
      if (wait) await delay(wait, undefined, { signal: this.signal })
      await this.send('Emulation.setTouchEmulationEnabled', { enabled: true })
      const { result } = await this.send('Runtime.evaluate', {
        expression: 'navigator.maxTouchPoints > 0', returnByValue: true,
      })
      if (result?.value) return
    }
    throw new Error('Chromium did not apply touch emulation')
  }

  _event(method, data) {
    this.emit('cdp', method, data)
    switch (method) {
      case 'Page.frameNavigated': {
        const { frame } = data
        if (frame.parentId) return
        this._captureRevision++
        this.#frame = frame.id
        this.#url = frame.url + (frame.urlFragment || '')
        this.#loader = frame.loaderId
        this.#states.clear()
        this.#states.add('commit')
        break
      }
      case 'Page.navigatedWithinDocument':
        if (data.frameId !== this.#frame) return
        this._captureRevision++
        this.#url = data.url
        break
      case 'Page.lifecycleEvent':
        if (data.frameId !== this.#frame) return
        if (data.name === 'init') {
          this._captureRevision++
          this.#generation++
          this.#states.clear()
          // document.open() replaces content without navigating the frame.
          if (this.#loader === data.loaderId) this.#states.add('commit')
          this.#loader = data.loaderId
        }
        if (!this.#loader) this.#loader = data.loaderId
        if (data.loaderId !== this.#loader) return
        this.#states.add(data.name)
        break
      case 'Network.responseReceived':
        if (data.type === 'Document' && data.frameId === this.#frame) {
          const { status, headers, url } = data.response
          this.#response = { loader: data.loaderId, value: {
            status: () => status, ok: () => status >= 200 && status < 300,
            headers: () => ({ ...headers }), url: () => url,
          } }
        }
        return
      case 'Runtime.consoleAPICalled': {
        const text = data.args.map(a => a.description ?? a.unserializableValue ?? String(a.value)).join(' ')
        this.emit('console', { type: () => data.type, text: () => text })
        return
      }
      case 'Runtime.exceptionThrown':
        this.emit('pageerror', pageError(data.exceptionDetails))
        return
      case 'Page.javascriptDialogOpening': {
        const handle = (accept, promptText) => this.send('Page.handleJavaScriptDialog', { accept, promptText })
        if (!this.emit('dialog', {
          message: () => data.message, type: () => data.type,
          accept: text => handle(true, text), dismiss: () => handle(false),
        })) handle(false).catch(() => {})
        return
      }
      case 'Inspector.targetCrashed':
        this._end(new Error('Page crashed'))
        return
      default: return
    }
    for (const check of this.#waiters) check()
  }

  #until(test, description, timeout) {
    return new Promise((resolve, reject) => {
      let timer
      const finish = error => {
        this.#waiters.delete(check)
        clearTimeout(timer)
        if (error) reject(error)
        else resolve()
      }
      const check = () => {
        try {
          this.signal.throwIfAborted()
          if (test()) finish()
        } catch (error) { finish(error) }
      }
      if (timeout) timer = setTimeout(() => finish(new TimeoutError(description, timeout)), timeout)
      this.#waiters.add(check)
      check()
    })
  }

  waitForLoadState(state = 'load', { timeout = this.timeout } = {}) {
    const event = loadState(state)
    return this.#until(() => this.#states.has(event), state, duration(timeout))
  }

  waitForURL(expected, { waitUntil = 'load', timeout = this.timeout } = {}) {
    const event = loadState(waitUntil)
    const match = url => {
      if (typeof expected === 'function') return expected(new URL(url))
      if (expected instanceof RegExp) return new RegExp(expected).test(url)
      return url === new URL(expected, this.#baseURL).href
    }
    return this.#until(() => this.#states.has(event) && match(this.#url), 'waitForURL', duration(timeout))
  }

  async #navigate(method, params, { timeout = this.timeout, waitUntil = 'load' }) {
    const event = loadState(waitUntil)
    const generation = this.#generation
    const started = performance.now()
    const result = await this.#command(method, params, duration(timeout))
    if (result.errorText || result.isDownload)
      throw new Error(`${params.url}: ${result.errorText || 'Navigation resulted in a download'}`)
    const sameDocument = method === 'Page.navigate' && !result.loaderId
    const startedLoading = () => sameDocument || (result.loaderId
      ? this.#loader === result.loaderId
      : this.#generation > generation)
    const remaining = timeout ? Math.max(1, Math.ceil(timeout - (performance.now() - started))) : 0
    await this.#until(() => startedLoading() && this.#states.has(event), method + ' ' + waitUntil, remaining)
    if (sameDocument || method === 'Page.setDocumentContent') return null
    return this.#response?.loader === this.#loader ? this.#response.value : null
  }

  async goto(url, options = {}) {
    const href = new URL(url, this.#baseURL).href
    return this.#navigate('Page.navigate', { url: href, referrer: options.referer }, options)
  }

  reload(options = {}) { return this.#navigate('Page.reload', {}, options) }

  async setContent(html, options = {}) {
    await this.#navigate('Page.setDocumentContent', { frameId: this.#frame, html }, options)
  }

  #command(method, params, timeout) {
    if (this.signal.aborted) return Promise.reject(this.signal.reason)
    return this.#context.browser()._connection.send(method, params, this.sessionId, timeout)
  }

  send(method, params) { return this.#command(method, params) }

  async evaluate(fn, ...args) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression: expression(fn, args), awaitPromise: true, returnByValue: true, userGesture: true,
    })
    if (exceptionDetails) throw pageError(exceptionDetails)
    const special = result.unserializableValue
    if (special) return special.endsWith('n') ? BigInt(special.slice(0, -1)) : Number(special)
    return result.value
  }

  async addInitScript(fn, ...args) {
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: expression(fn, args) })
  }

  url() { return this.#url }
  title() { return this.evaluate('document.title') }
  async snapshot({ maxChars = 4000 } = {}) {
    if (!Number.isSafeInteger(maxChars) || maxChars < 1)
      throw new RangeError('maxChars must be a positive integer')
    const { nodes } = await this.send('Accessibility.getFullAXTree')
    // Chromium returns the AX tree in breadth-first order. Walk it in reading
    // order, eliding anonymous containers and duplicate labels under controls.
    const byId = new Map(nodes.map(n => [n.nodeId, n]))
    const stack = nodes.length ? [[nodes[0], 0, '']] : []
    let text = ''
    while (stack.length) {
      const [node, depth, parent] = stack.pop()
      if (!node) continue
      const role = node.role?.value
      const name = node.name?.value?.trim() || ''
      const show = !node.ignored && role !== 'InlineTextBox' &&
        !(role === 'StaticText' && (!name || name === parent)) &&
        !(!name && ['generic', 'none', 'group', 'paragraph'].includes(role))
      if (show) {
        const fields = [role === 'StaticText' ? '' : role, name && JSON.stringify(name)]
        if (node.value?.value != null) fields.push('=' + JSON.stringify(node.value.value))
        for (const p of node.properties || []) {
          if (['checked', 'expanded', 'disabled', 'pressed', 'selected', 'level'].includes(p.name))
            fields.push(p.name + '=' + p.value.value)
        }
        text += '  '.repeat(Math.min(depth, 8)) + fields.filter(Boolean).join(' ') + '\n'
        if (text.length > maxChars + 1) return text.slice(0, maxChars - 1) + '…'
      }
      for (let i = (node.childIds?.length ?? 0) - 1; i >= 0; i--)
        stack.push([byId.get(node.childIds[i]), show ? depth + 1 : depth, show ? name : parent])
    }
    return text.trimEnd()
  }
  content() {
    return this.evaluate(() => {
      const prefix = document.doctype ? new XMLSerializer().serializeToString(document.doctype) : ''
      return prefix + document.documentElement.outerHTML
    })
  }
  screenshot(options) { return screenshot(this, options) }
  async sweep(options) {
    const { sweep } = await import('./sweep.js')
    return sweep(this, options)
  }
  pdf(options) { return pdf(this, options) }
  context() { return this.#context }
  viewportSize() { return { ...this.#viewport } }
  setDefaultTimeout(ms) { this.timeout = duration(ms) }

  async setViewportSize({ width, height }) {
    if (![width, height].every(n => Number.isInteger(n) && n > 0))
      throw new RangeError('Viewport width and height must be positive integers')
    this._captureRevision++
    await this.send('Emulation.setDeviceMetricsOverride', {
      width, height, mobile: this.#mobile, deviceScaleFactor: this.deviceScaleFactor,
    })
    this.#viewport = { width, height }
    this._captureRevision++
  }

  isClosed() { return this.signal.aborted }

  _end(error = new Error('Page closed')) {
    if (this.signal.aborted) return
    const browser = this.#context.browser()
    this.#controller.abort(error)
    browser._connection.cancel(this.sessionId, error)
    browser._sessions.delete(this.sessionId)
    this.#context._pages.delete(this)
    for (const check of this.#waiters) check()
    this.emit('close', this)
  }

  close() {
    if (this.#ownsContext) return this.#context.close()
    if (this.isClosed()) return Promise.resolve()
    if (this.#closing) return this.#closing
    this.#closing = this.#context.browser().send('Target.closeTarget', { targetId: this.targetId })
      .then(() => this._end(), error => {
        this.#closing = undefined
        throw error
      })
    return this.#closing
  }

  async [Symbol.asyncDispose]() { await this.close() }
}
