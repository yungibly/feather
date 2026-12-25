import { EventEmitter } from 'node:events'
import type { Buffer } from 'node:buffer'

export class TimeoutError extends Error {
  constructor(what: string, ms: number)
}

export interface TimeoutOptions {
  /** In milliseconds. Zero disables the wait deadline. */
  timeout?: number
}
export interface ConnectionOptions extends TimeoutOptions {
  /** Default 30000. Also applies to evaluate() and direct CDP requests. */
  protocolTimeout?: number
}
export interface LaunchOptions extends ConnectionOptions {
  /** Locate a separate Chrome Headless Shell installation. */
  headlessShell?: boolean
  /** Use software compositing, unpaced frames, grouped clicks and fast lossless PNG. */
  fast?: boolean
  executablePath?: string
  args?: readonly string[]
  /** Default true. */
  chromiumSandbox?: boolean
  /** Default true. */
  headless?: boolean
}

export const chromium: {
  executablePath(options?: { headlessShell?: boolean }): string
  launch(options?: LaunchOptions): Promise<Browser>
  connectOverCDP(endpoint: string | URL, options?: ConnectionOptions): Promise<Browser>
}

export interface Viewport { width: number; height: number }
export interface ContextOptions extends TimeoutOptions {
  viewport?: Viewport
  deviceScaleFactor?: number
  isMobile?: boolean
  hasTouch?: boolean
  userAgent?: string
  extraHTTPHeaders?: Record<string, string>
  baseURL?: string
  locale?: string
  timezoneId?: string
  colorScheme?: 'light' | 'dark' | 'no-preference'
}

export interface PageOptions extends ContextOptions {
  /** Prepare one unused page with its own fresh context during this job. */
  prefetch?: boolean
}

export class Browser extends EventEmitter<{
  cdp: [method: string, params: any, sessionId?: string]
  disconnected: [browser: Browser]
}> {
  private constructor()
  version(): string
  isConnected(): boolean
  contexts(): BrowserContext[]
  newContext(options?: ContextOptions): Promise<BrowserContext>
  /** This page and its fresh context share a lifetime. */
  newPage(options?: PageOptions): Promise<Page>
  clearPrefetch(): Promise<void>
  withPage<T>(fn: (page: Page) => T, options?: PageOptions): Promise<Awaited<T>>
  send<T = any>(method: string, params?: object, sessionId?: string): Promise<T>
  close(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}

export interface Cookie {
  name: string
  value: string
  url?: string
  domain?: string
  path?: string
  expires?: number
  secure?: boolean
  httpOnly?: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
}

export class BrowserContext {
  private constructor()
  readonly id: string
  browser(): Browser
  pages(): Page[]
  newPage(): Promise<Page>
  cookies(): Promise<Cookie[]>
  addCookies(cookies: readonly Cookie[]): Promise<void>
  clearCookies(): Promise<void>
  close(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}

export interface ScreenshotOptions {
  path?: string
  type?: 'png' | 'jpeg' | 'jpg' | 'webp'
  quality?: number
  fullPage?: boolean
  selector?: string
  clip?: Viewport & { x: number; y: number }
  omitBackground?: boolean
  scale?: 'device' | 'css'
  /** Defaults to true for PNG in fast mode. Set false for standard compression. */
  optimizeForSpeed?: boolean
  waitForFonts?: boolean
  /** Default 32 million output pixels. */
  maxPixels?: number
}

export interface SweepOptions {
  directory?: string
  viewports?: readonly Viewport[]
  colorSchemes?: readonly ('light' | 'dark')[]
  waitFor?: string
  fullPage?: boolean
}

export interface SweepResult extends Viewport {
  colorScheme: 'light' | 'dark' | null
  path: string
  bytes: number
}

export interface PDFOptions {
  path?: string
  waitForFonts?: boolean
  landscape?: boolean
  printBackground?: boolean
  displayHeaderFooter?: boolean
  headerTemplate?: string
  footerTemplate?: string
  scale?: number
  paperWidth?: number
  paperHeight?: number
  marginTop?: number
  marginBottom?: number
  marginLeft?: number
  marginRight?: number
  pageRanges?: string
  preferCSSPageSize?: boolean
  generateTaggedPDF?: boolean
  generateDocumentOutline?: boolean
}

export type LoadState = 'load' | 'domcontentloaded' | 'networkidle' | 'commit'
export interface NavigationOptions extends TimeoutOptions { waitUntil?: LoadState }
export interface Response {
  url(): string
  ok(): boolean
  status(): number
  headers(): Record<string, string>
}
export interface Dialog {
  message(): string
  type(): string
  accept(text?: string): Promise<void>
  dismiss(): Promise<void>
}
export interface ConsoleMessage {
  type(): string
  text(): string
}

export interface SelectorOptions extends TimeoutOptions {
  state?: 'attached' | 'detached' | 'visible' | 'hidden'
}
export interface ClickOptions extends TimeoutOptions {
  clickCount?: number
  button?: 'left' | 'right' | 'middle'
}
export interface TypeOptions extends TimeoutOptions { delay?: number }
export interface PollOptions extends TimeoutOptions { polling?: number }

export class Locator {
  private constructor()
  readonly page: Page
  readonly css: string
  /** Null for an unindexed locator. A negative index counts from the end. */
  readonly index: number | null
  first(): Locator
  last(): Locator
  nth(index: number): Locator
  count(): Promise<number>
  allTextContents(): Promise<string[]>
  waitFor(options?: SelectorOptions): Promise<void>
  isVisible(): Promise<boolean>
  isChecked(options?: TimeoutOptions): Promise<boolean>
  textContent(options?: TimeoutOptions): Promise<string>
  innerText(options?: TimeoutOptions): Promise<string>
  getAttribute(name: string, options?: TimeoutOptions): Promise<string | null>
  inputValue(options?: TimeoutOptions): Promise<string>
  focus(options?: TimeoutOptions): Promise<void>
  hover(options?: TimeoutOptions): Promise<void>
  click(options?: ClickOptions): Promise<void>
  check(options?: TimeoutOptions): Promise<void>
  uncheck(options?: TimeoutOptions): Promise<void>
  fill(value: string, options?: TimeoutOptions): Promise<void>
  type(value: string, options?: TypeOptions): Promise<void>
  press(key: string, options?: TimeoutOptions): Promise<void>
}

export class Page extends EventEmitter<{
  cdp: [method: string, params: any]
  console: [message: ConsoleMessage]
  pageerror: [error: Error]
  dialog: [dialog: Dialog]
  close: [page: Page]
}> {
  private constructor()
  readonly targetId: string
  readonly sessionId: string
  readonly signal: AbortSignal
  readonly deviceScaleFactor: number
  readonly timeout: number
  context(): BrowserContext
  setDefaultTimeout(ms: number): void
  viewportSize(): Viewport
  setViewportSize(viewport: Viewport): Promise<void>
  goto(url: string | URL, options?: NavigationOptions & { referer?: string }): Promise<Response | null>
  reload(options?: NavigationOptions): Promise<Response | null>
  setContent(html: string, options?: NavigationOptions): Promise<void>
  url(): string
  title(): Promise<string>
  content(): Promise<string>
  waitForLoadState(state?: LoadState, options?: TimeoutOptions): Promise<void>
  waitForURL(expected: string | URL | RegExp | ((url: URL) => boolean), options?: NavigationOptions): Promise<void>
  evaluate<A extends unknown[], T>(fn: (...args: A) => T, ...args: A): Promise<Awaited<T>>
  evaluate<T = unknown>(expression: string): Promise<T>
  addInitScript<A extends unknown[]>(fn: (...args: A) => unknown, ...args: A): Promise<void>
  addInitScript(expression: string): Promise<void>
  send<T = any>(method: string, params?: object): Promise<T>
  snapshot(options?: { maxChars?: number }): Promise<string>
  screenshot(options?: ScreenshotOptions): Promise<Buffer>
  sweep(options?: SweepOptions): Promise<SweepResult[]>
  pdf(options?: PDFOptions): Promise<Buffer>
  waitForFunction<A, T>(fn: (arg: A) => T, arg: A, options?: PollOptions): Promise<Awaited<T>>
  waitForFunction<T = unknown>(predicate: string | (() => T), arg?: undefined, options?: PollOptions): Promise<Awaited<T>>
  waitForSelector(css: string, options?: SelectorOptions): Promise<void>
  locator(css: string): Locator
  isVisible(css: string): Promise<boolean>
  isChecked(css: string, options?: TimeoutOptions): Promise<boolean>
  textContent(css: string, options?: TimeoutOptions): Promise<string>
  innerText(css: string, options?: TimeoutOptions): Promise<string>
  getAttribute(css: string, name: string, options?: TimeoutOptions): Promise<string | null>
  inputValue(css: string, options?: TimeoutOptions): Promise<string>
  focus(css: string, options?: TimeoutOptions): Promise<void>
  hover(css: string, options?: TimeoutOptions): Promise<void>
  click(css: string, options?: ClickOptions): Promise<void>
  check(css: string, options?: TimeoutOptions): Promise<void>
  uncheck(css: string, options?: TimeoutOptions): Promise<void>
  fill(css: string, value: string, options?: TimeoutOptions): Promise<void>
  type(css: string, value: string, options?: TypeOptions): Promise<void>
  press(css: string, key: string, options?: TimeoutOptions): Promise<void>
  isClosed(): boolean
  close(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}
