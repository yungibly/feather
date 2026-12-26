import { EventEmitter } from 'node:events'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { connect, duration, executablePath, start } from './lib/connection.js'
import { Page } from './lib/page.js'

export { TimeoutError } from './lib/connection.js'
export { Locator } from './lib/dom.js'
export { Page }

async function open(transport, options) {
  const timeout = duration(options.timeout ?? 10000)
  const connection = await transport()
  try {
    const { product, userAgent } = await connection.send('Browser.getVersion', {}, undefined, timeout)
    return new Browser(connection, product.split('/').pop(), !connection.remote && options.fast === true, userAgent)
  } catch (error) {
    await connection.shutdown()
    throw error
  }
}

export const chromium = {
  executablePath,
  launch: (options = {}) => open(() => start(options), options),
  connectOverCDP: (endpoint, options = {}) => open(() => connect(endpoint, options), options),
}

// Only options explicitly applied in Page._adopt() can differ between
// preparing an unused about:blank target and handing it to its first job.
function fixedOptions({ viewport, timeout, baseURL, colorScheme, extraHTTPHeaders,
  deviceScaleFactor, isMobile, hasTouch, userAgent, locale, timezoneId, ...fixed }) {
  return fixed
}

export class Browser extends EventEmitter {
  #version
  #closing
  #spare
  #generation = 0
  #draining = new Set()
  _contexts = new Set()
  _sessions = new Map()

  constructor(connection, version, fast, userAgent) {
    super()
    this._fast = fast
    this._userAgent = userAgent
    this._connection = connection
    this.#version = version
    connection.on('event', (method, params, session) => {
      if (method === 'Target.detachedFromTarget') this._sessions.get(params.sessionId)?._end()
      this._sessions.get(session)?._event(method, params)
      this.emit('cdp', method, params, session)
    })
    connection.once('disconnect', reason => {
      this.#spare = undefined
      for (const ctx of this._contexts) ctx._end(reason)
      this.emit('disconnected', this)
    })
  }

  version() { return this.#version }
  isConnected() { return !this.#closing && !this._connection.error }
  contexts() { return [...this._contexts].filter(ctx => !ctx._reserved) }
  send(method, params, sessionId) { return this._connection.send(method, params, sessionId) }

  newContext(options = {}) { return this.#createContext(options, false) }

  async #createContext(options, reserved) {
    if (!this.isConnected()) throw new Error('Browser is closed')
    const { browserContextId } = await this.send('Target.createBrowserContext', { disposeOnDetach: true })
    // A disconnect or shutdown can win the race with context creation.
    if (!this.isConnected()) {
      await this.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {})
      throw new Error('Browser is closed')
    }
    const context = new BrowserContext(this, browserContextId, options)
    context._reserved = reserved
    this._contexts.add(context)
    return context
  }

  async #freshPage(options, reserved = false) {
    const ctx = await this.#createContext(options, reserved)
    try {
      return await ctx._newPage(true)
    } catch (error) {
      await ctx.close().catch(() => {})
      throw error
    }
  }

  #prepare(options, generation) {
    const spare = { options }
    this.#spare = spare
    spare.page = nextTurn().then(async () => {
      // A clear in the same turn can avoid launching a renderer entirely.
      if (spare.cancelled || generation !== this.#generation || !this.isConnected()) return
      spare.loading = true
      try {
        return await this.#freshPage(options, true)
      } catch {
        return null
      } finally {
        spare.loading = false
      }
    })
    return spare
  }

  // Keep at most one unused blank page ahead of the consumer. A used context
  // is always disposed by its owner and never returned to this slot.
  async newPage({ prefetch = false, ...options } = {}) {
    if (!this.isConnected()) throw new Error('Browser is closed')
    if (!prefetch) return this.#freshPage(options)
    const copy = structuredClone(options)
    const generation = this.#generation
    const spare = this.#spare
    this.#spare = undefined
    // A short job can finish while the next renderer is still starting.
    // Once this caller owns the pending reservation, start one successor
    // during that wait if the same settings have already worked.
    let page, successor
    if (spare?.loading && isDeepStrictEqual(spare.options, copy)) successor = this.#prepare(copy, generation)
    try {
      page = spare && await spare.page
      if (page && (page.isClosed() || !await page.context()._claim(page, copy))) {
        await page.close()
        page = undefined
      }
      page ??= await this.#freshPage(copy)
      if (!this.isConnected() || page.isClosed()) throw new Error('Page closed during creation')
    } catch (error) {
      // A concurrent caller may already own the successor.
      const cleanup = []
      if (successor && successor === this.#spare) cleanup.push(this.#releaseSpare())
      if (page) cleanup.push(page.close())
      await Promise.allSettled(cleanup)
      throw error
    }
    if (!this.#spare && generation === this.#generation) this.#prepare(copy, generation)
    return page
  }

  #releaseSpare() {
    const spare = this.#spare
    this.#spare = undefined
    spare.cancelled = true
    const release = spare.page.then(page => page?.close()).finally(() => this.#draining.delete(release))
    this.#draining.add(release)
    return release
  }

  async clearPrefetch() {
    // Outstanding foreground requests can still finish, but cannot refill the slot.
    this.#generation++
    if (this.#spare) this.#releaseSpare()
    if (this.#draining.size) await Promise.all(this.#draining)
    // A spare whose creation failed may also have failed to dispose while
    // we waited. Retry only those hidden contexts with no caller to do so.
    const pending = []
    for (const ctx of this._contexts) if (ctx._retrySpare) pending.push(ctx.close())
    await Promise.all(pending)
  }

  async withPage(fn, options) {
    const page = await this.newPage(options)
    try {
      return await fn(page)
    } finally {
      await page.close()
    }
  }

  close() {
    return this.#closing ??= this.#shutdown()
  }

  async #shutdown() {
    const conn = this._connection
    try {
      // An attached browser belongs to its host. Release only our own contexts.
      if (conn.remote) {
        await this.clearPrefetch()
        await Promise.all([...this._contexts].map(c => c.close()))
      } else this.#spare = undefined
    } finally {
      await conn.shutdown()
      conn.end(new Error('Browser closed'))
    }
  }

  async [Symbol.asyncDispose]() { await this.close() }
}

export class BrowserContext {
  #browser
  #options
  #closing
  #closed = false
  _pages = new Set()

  constructor(browser, id, options) {
    this.#browser = browser
    this.id = id
    this.#options = options
  }

  browser() { return this.#browser }
  pages() { return [...this._pages] }

  // A spare can change its defaults before any user content reaches it.
  async _claim(page, options) {
    if (!this._reserved || this.#closed || this.#closing) return false
    if (!isDeepStrictEqual(fixedOptions(this.#options), fixedOptions(options))) return false
    await page._adopt(options)
    this.#options = options
    this._reserved = false
    return true
  }

  async #send(method, params) {
    if (this.#closed || this.#closing) throw new Error('Browser context is closed')
    return this.#browser.send(method, { ...params, browserContextId: this.id })
  }

  newPage() { return this._newPage(false) }

  async _newPage(ownsContext) {
    const { targetId } = await this.#send('Target.createTarget', { url: 'about:blank' })
    const browser = this.#browser
    let page
    try {
      const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true })
      if (this.#closed || this.#closing) throw new Error('Browser context is closed')
      page = new Page(this, targetId, sessionId, ownsContext)
      this._pages.add(page)
      browser._sessions.set(sessionId, page)
      // Pre-size a spare, then apply the actual job's emulation exactly once.
      // Disabling a previous touch override can lose desktop hover in Chromium.
      await page._initialize(this._reserved ? { viewport: this.#options.viewport } : this.#options)
      if (page.isClosed() || this.#closing) throw new Error('Page closed during creation')
      return page
    } catch (e) {
      page?._end(e)
      if (!ownsContext) await browser.send('Target.closeTarget', { targetId }).catch(() => {})
      throw e
    }
  }

  async cookies() { return (await this.#send('Storage.getCookies')).cookies }
  async addCookies(cookies) { await this.#send('Storage.setCookies', { cookies }) }
  async clearCookies() { await this.#send('Storage.clearCookies') }

  close() {
    if (this.#closed) return Promise.resolve()
    if (this.#closing) return this.#closing
    this.#closing = this.#send('Target.disposeBrowserContext').then(() => this._end(), error => {
      // A failed disposal can leave a live context. Allow another close()
      // to retry unless a disconnect already ended it.
      this.#closing = undefined
      if (this._reserved) this._retrySpare = true
      throw error
    })
    return this.#closing
  }

  _end(reason) {
    this.#closed = true
    this.#browser._contexts.delete(this)
    for (const page of this._pages) page._end(reason)
  }

  async [Symbol.asyncDispose]() { await this.close() }
}
