import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'

export function duration(ms, name = 'timeout') {
  if (!Number.isInteger(ms) || ms < 0 || ms > 2 ** 31 - 1)
    throw new RangeError(`${name} must be a non-negative integer in milliseconds (max 2147483647)`)
  return ms
}

export class TimeoutError extends Error {
  name = 'TimeoutError'
  constructor(what, ms) { super(`${what} timed out after ${ms}ms`) }
}

// Private opt-in. Raw page.send() calls must still receive ordinary CDP JSON.
export const binaryResponse = Symbol('binaryResponse')

// Chromium sends unescaped base64 between a short header and trailer. Decode
// frame fragments directly into the final Buffer, avoiding a large joined JSON
// string and another copy in JSON.parse. Unfamiliar framing uses normal JSON.
export function decodeCapture(parts, id, sessionId) {
  const header = '{"id":' + id + ',"result":{"data":"'
  const trailer = '"},"sessionId":"' + sessionId + '"}'
  if (!parts[0].startsWith(header) || !parts.at(-1).endsWith(trailer)) return
  const chunks = parts.slice()
  chunks[0] = chunks[0].slice(header.length)
  chunks[chunks.length - 1] = chunks.at(-1).slice(0, -trailer.length)
  const size = chunks.reduce((n, chunk) => n + chunk.length, 0)
  if (!size || size % 4 || chunks.at(-1).length < 4) return
  const padding = chunks.at(-1).endsWith('==') ? 2 : Number(chunks.at(-1).endsWith('='))
  const buffer = Buffer.allocUnsafe(size / 4 * 3 - padding)
  let offset = 0, carry = ''
  for (const chunk of chunks) {
    if (chunk.includes('"') || chunk.includes('\\')) return
    let start = 0
    if (carry) {
      start = 4 - carry.length
      carry += chunk.slice(0, start)
      if (carry.length < 4) continue
      offset += buffer.write(carry, offset, 'base64')
    }
    const end = chunk.length - (chunk.length - start) % 4
    if (end > start) offset += buffer.write(chunk.slice(start, end), offset, 'base64')
    carry = chunk.slice(end)
  }
  if (offset === buffer.length) return buffer
}

// The same multiplexed CDP connection carries browser, page and worker traffic.
class Connection extends EventEmitter {
  #id = 0
  #pending = new Map()
  error

  constructor(write, protocolTimeout, codec) {
    super()
    this.write = write
    this.protocolTimeout = protocolTimeout
    this.codec = codec
  }

  send(method, params = {}, sessionId, timeout = this.protocolTimeout) {
    return new Promise((resolve, reject) => {
      if (this.error) throw this.error
      const id = ++this.#id
      const message = { id, method, params, sessionId }
      const data = this.codec ? this.codec.encode(message) : JSON.stringify(message)
      const timer = timeout && setTimeout(() => {
        this.#pending.delete(id)
        reject(new TimeoutError(method, timeout))
      }, timeout)
      this.#pending.set(id, { resolve, reject, method, timer, sessionId, binary: params?.[binaryResponse] })
      try {
        this.write(data)
      } catch (error) {
        this.#pending.delete(id)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  receive(data) {
    if (this.error) return
    let msg
    if (Array.isArray(data)) {
      const id = Number(/^\{"id":(\d+),/.exec(data[0])?.[1])
      const task = this.#pending.get(id)
      const bytes = task?.binary && decodeCapture(data, id, task.sessionId)
      if (bytes) msg = { id, result: { data: bytes } }
      else data = data.join('')
    }
    try {
      msg ??= this.codec ? this.codec.decode(data, id => this.#pending.get(id)?.binary) : JSON.parse(data)
    } catch (e) {
      this.end(new Error('Malformed response from Chromium', { cause: e }))
      return
    }
    if (!msg.id) {
      this.emit('event', msg.method, msg.params, msg.sessionId)
      return
    }
    const task = this.#pending.get(msg.id)
    if (!task) return // Late reply after a timeout or page disposal.
    this.#pending.delete(msg.id)
    clearTimeout(task.timer)
    if (msg.error) {
      const { code, message, data } = msg.error
      task.reject(Object.assign(new Error(`${task.method}: ${message}${data ? ' ' + data : ''}`), { code }))
    } else task.resolve(msg.result)
  }

  cancel(sessionId, error) {
    for (const [id, task] of this.#pending) {
      if (sessionId && sessionId !== task.sessionId) continue
      this.#pending.delete(id)
      clearTimeout(task.timer)
      task.reject(error)
    }
  }

  end(error) {
    if (this.error) return
    this.error = error
    this.cancel(null, error)
    this.emit('disconnect', error)
  }
}

export function executablePath({ headlessShell = false } = {}) {
  if (headlessShell) {
    if (process.env.FEATHER_CHROMIUM_SHELL) return process.env.FEATHER_CHROMIUM_SHELL
    const names = ['chrome-headless-shell', 'chromium-headless-shell']
    const found = (process.env.PATH || '').split(delimiter).filter(Boolean)
      .flatMap(dir => names.map(name => join(dir, process.platform === 'win32' ? name + '.exe' : name)))
      .find(p => existsSync(p)) ?? cachedChromium(true)
    if (!found) throw new Error('Chrome Headless Shell not found. Set FEATHER_CHROMIUM_SHELL or install it with npx playwright install chromium-headless-shell.')
    return found
  }
  if (process.env.FEATHER_CHROMIUM) return process.env.FEATHER_CHROMIUM
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH
  const names = process.platform === 'win32'
    ? ['chrome.exe', 'chromium.exe', 'msedge.exe']
    : ['chromium', 'chromium-browser', 'google-chrome-stable', 'google-chrome']
  const paths = (process.env.PATH || '').split(delimiter).filter(Boolean)
    .flatMap(dir => names.map(name => join(dir, name)))
  if (process.platform === 'darwin') {
    for (const name of ['Google Chrome', 'Chromium'])
      paths.push(`/Applications/${name}.app/Contents/MacOS/${name}`)
  }
  if (process.platform === 'win32') {
    for (const root of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean)) {
      paths.push(join(root, 'Google/Chrome/Application/chrome.exe'), join(root, 'Microsoft/Edge/Application/msedge.exe'))
    }
  }
  const file = paths.find(p => existsSync(p)) ?? cachedChromium()
  if (!file) throw new Error('Chromium not found. Set FEATHER_CHROMIUM or pass executablePath to launch(). For Chrome Headless Shell, use --shell or launch({ headlessShell: true }).')
  return file
}

// Agents may have Playwright's downloaded browser but no system Chromium.
// Only look for the executable. Never import a driver or download a binary.
function cachedChromium(shell = false) {
  const base = process.platform === 'darwin' ? join(homedir(), 'Library/Caches')
    : process.platform === 'win32' ? process.env.LOCALAPPDATA
      : process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || (base && join(base, 'ms-playwright'))
  if (!cache || cache === '0') return
  let entries
  try { entries = readdirSync(cache) } catch { return }
  const pattern = shell ? /^chromium_headless_shell-\d+$/ : /^chromium-\d+$/
  const revision = name => Number(name.split('-').pop())
  const builds = entries.filter(name => pattern.test(name)).sort((a, b) => revision(b) - revision(a))
  let files
  if (shell) {
    const platform = process.platform === 'win32' ? 'win64'
      : process.platform === 'darwin' ? 'mac-' + process.arch : 'linux64'
    const ext = process.platform === 'win32' ? '.exe' : ''
    const binary = 'chrome-headless-shell-' + platform + '/chrome-headless-shell' + ext
    const legacy = 'chrome-' + (process.platform === 'darwin' ? 'mac' : platform.replace(/64$/, '')) +
      '/headless_shell' + ext
    files = [binary, legacy]
  } else if (process.platform === 'darwin') {
    files = ['chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac/Chromium.app/Contents/MacOS/Chromium']
  } else if (process.platform === 'win32') files = ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe']
  else files = ['chrome-linux64/chrome', 'chrome-linux/chrome']
  // New Playwright builds name Linux ARM64 explicitly. Keep older layouts as fallbacks.
  if (process.platform === 'linux' && process.arch === 'arm64')
    files.unshift(shell ? 'chrome-headless-shell-linux-arm64/chrome-headless-shell' : 'chrome-linux-arm64/chrome')
  return builds.flatMap(build => files.map(file => join(cache, build, file))).find(p => existsSync(p))
}

export async function start({ headlessShell = false, executablePath: executable = executablePath({ headlessShell }), args = [],
  headless = true, chromiumSandbox = true, protocolTimeout = 30000, fast = false, binaryPipe = false }) {
  duration(protocolTimeout, 'protocolTimeout')
  if (fast && !headless) throw new Error('fast mode requires headless Chromium')
  if (headlessShell && !headless) throw new Error('Headless Shell requires headless mode')
  if (args.some(s => /^--(user-data-dir|remote-debugging[^=]*)(=|$)/.test(s)))
    throw new Error('Feather manages the profile and debugging pipe')
  const codec = binaryPipe ? await import('./pipe.js') : undefined
  const profile = await mkdtemp(join(tmpdir(), 'feather-'))
  const flags = [
    '--no-first-run', '--no-default-browser-check', '--no-startup-window',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--disable-dev-shm-usage',
    '--no-service-autorun', '--password-store=basic', '--use-mock-keychain',
    '--force-color-profile=srgb',
    ...(headless ? [
      '--headless', '--hide-scrollbars', '--mute-audio',
      // Advertise a desktop mouse in headless mode, including CSS :hover.
      '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
      '--enable-features=CDPScreenshotNewSurface',
    ] : []),
    // Opt in for static fixtures only. Animation timing changes without vsync.
    ...(fast ? ['--disable-frame-rate-limit', '--disable-gpu-vsync', '--disable-gpu-compositing'] : []),
    ...(!chromiumSandbox ? ['--no-sandbox'] : []),
    ...args, binaryPipe ? '--remote-debugging-pipe=cbor' : '--remote-debugging-pipe', '--user-data-dir=' + profile,
  ]
  const cleanup = () => rm(profile, { force: true, recursive: true, maxRetries: 5 })
  let child
  try {
    child = spawn(executable, flags, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], windowsHide: true })
  } catch (error) {
    await cleanup()
    throw error
  }

  const [, , stderr, input, output] = child.stdio
  let logs = ''
  stderr.setEncoding('utf8').on('data', chunk => { logs = (logs + chunk).slice(-4096) })
  const conn = new Connection(data => input.write(codec ? data : data + '\0'), protocolTimeout, codec)
  if (codec) {
    output.on('data', codec.frames(frame => conn.receive(frame),
      () => conn.end(new Error('Invalid binary pipe framing. Check Chromium support or disable binaryPipe.'))))
  } else {
    // NUL-terminated UTF-8. Never rescan all previous pieces of a large screenshot.
    const pieces = []
    output.setEncoding('utf8').on('data', chunk => {
      let from = 0, end
      while ((end = chunk.indexOf('\0', from)) !== -1) {
        const tail = chunk.slice(from, end)
        if (pieces.length) {
          if (tail) pieces.push(tail)
          conn.receive(pieces)
          pieces.length = 0
        } else if (tail) conn.receive(tail)
        from = end + 1
      }
      if (from < chunk.length) pieces.push(chunk.slice(from))
    })
  }

  const ended = reason => conn.end(new Error(`Chromium disconnected (${reason})\n${logs}`.trim()))
  input.on('error', ended)
  output.on('error', ended).on('end', () => ended('pipe closed'))
  const closed = new Promise(resolve => {
    child.once('error', error => { conn.end(error); resolve() })
    child.once('exit', (code, signal) => { ended(signal || 'code ' + code); resolve() })
  }).then(cleanup)
  // A crash can trigger cleanup before the caller reaches browser.close().
  closed.catch(() => {})
  conn.shutdown = async () => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 2500)
    try {
      if (!conn.error) await conn.send('Browser.close', {}, undefined, 2000).catch(() => {})
      await closed
    } finally {
      clearTimeout(timer)
    }
  }
  return conn
}

export async function connect(endpoint, { protocolTimeout = 30000, timeout = 10000 }) {
  duration(protocolTimeout, 'protocolTimeout')
  const signal = timeout ? AbortSignal.timeout(timeout) : undefined
  let url = new URL(endpoint)
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    const response = await fetch(new URL('/json/version', url), { signal })
    if (!response.ok) throw new Error('CDP discovery failed: HTTP ' + response.status)
    url = new URL((await response.json()).webSocketDebuggerUrl)
  }
  const socket = new WebSocket(url)
  const conn = new Connection(data => socket.send(data), protocolTimeout)
  conn.remote = true
  conn.shutdown = async () => socket.close()
  socket.onmessage = event => conn.receive(event.data)
  socket.onclose = () => conn.end(new Error('CDP WebSocket disconnected'))
  socket.onerror = () => conn.end(new Error('CDP WebSocket error'))
  await new Promise((resolve, reject) => {
    const abort = () => { socket.close(); reject(new TimeoutError('CDP handshake', timeout)) }
    conn.once('disconnect', reject)
    socket.onopen = () => {
      signal?.removeEventListener('abort', abort)
      conn.off('disconnect', reject)
      resolve()
    }
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
  })
  return conn
}
