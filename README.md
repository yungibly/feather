# Feather

Headless Chromium for screenshots, agent scripts and browser tests. Feather uses the installed Chromium engine over the Chrome DevTools Protocol (CDP). The Node driver has **zero package dependencies**. No browser download, server, build step or Playwright runtime is involved.

Use **batch** for independent tasks, **session** for follow-up actions on one page, or the JavaScript API for control flow and test assertions. Local launches use a private pipe, a temporary profile and Chromium's sandbox by default.

For a quick agent check, send one job to the CLI. This reads three selectors in one browser call and returns any page errors in the same JSON reply.

```sh
echo '{"url":":5173","diagnostics":true,"actions":[{"waitFor":"main"},{"inspect":["h1","button",".error"]}]}' | feather batch
```

## Install

```sh
brew install yungibly/tap/feather
feather --version
feather guide
printf '<h1>Ready</h1>' | feather screenshot --html - -o ready.png
```

Homebrew installs Node. Use your existing Chrome or Chromium. If you have only the Headless Shell from Fastshot or Playwright, add `--shell` to the screenshot command. For the JavaScript library or a local CLI, use Node 22.12+ and the [release archive](https://github.com/yungibly/feather/releases).

```sh
npm install https://github.com/yungibly/feather/releases/download/v0.5.0/feather-cdp-0.5.0.tgz
npx --no-install feather --help
```

## High-throughput jobs

For static screenshots and form tests, try `feather batch --shell --fast --prefetch`. Use `session` when the next command should see the previous command’s page. For scripts that transfer large images, try `--binary-pipe`.

Feather 0.5 completed **29% more jobs per second** than 0.4 while [alternating desktop and mobile settings](https://github.com/yungibly/feather/blob/main/bench/prefetch.md). Each job used a fresh browser context, submitted a form with trusted input and captured a PNG. All 216 comparisons against 0.4 and Playwright matched byte for byte. See the [benchmarks](https://github.com/yungibly/feather/tree/main/bench) for fixed-profile jobs, individual operations and the limits of each comparison.

```sh
# From the source directory, with Chrome Headless Shell installed
node bin/feather.js batch --shell --fast --prefetch < examples/jobs.jsonl
node examples/fast.mjs
```

These switches are independent.

- **`--shell`** selects the separate Chrome Headless Shell browser shipped for Playwright's headless Chromium runs. Feather looks for `FEATHER_CHROMIUM_SHELL`, an executable on PATH, then the Playwright browser cache. If needed, install it once using `npx playwright@1.62.1 install chromium-headless-shell`. A custom cache can be set with `PLAYWRIGHT_BROWSERS_PATH`. Omit this flag for the full desktop browser, including when your test depends on desktop Chrome features.
- **`--binary-pipe`** or `chromium.launch({ binaryPipe: true })` selects Chromium's local CBOR transport. Try it for multi-megabyte screenshots, PDFs and script payloads. It avoids base64 conversion for captures without changing image encoding. Small commands can be slower. Use the default JSON transport for older Chromium builds and WebSocket connections. Raw `page.send()` calls retain CDP's usual base64 strings.
- **`--fast`** uses software compositing, unpaced frames and Chromium's faster lossless PNG encoder. It groups native events for undelayed clicks, double-clicks, shortcuts and typing. Fast PNGs can take more space on disk. Use `optimizeForSpeed: false` in screenshot options to request standard compression. Software and GPU rendering can differ, including text antialiasing on macOS. Leave fast mode off for GPU, animation, frame timing or exact visual baselines made in another mode.
- **`--prefetch`** prepares one unused blank page in a separate context while the current job runs. It never starts the next job's actions early. It increases the amount of live browser state. The next job can choose its own viewport, device scale, mobile and touch settings, user agent, locale, time zone, color scheme, HTTP headers, base URL and timeout. `browser.contexts()` lists active contexts handed to callers. Use `await browser.clearPrefetch()` between bursts to release the unused context, or close the browser as usual.

The library equivalents are `chromium.launch({ headlessShell: true, fast: true })` and `browser.newPage({ prefetch: true })` or `browser.withPage(fn, { prefetch: true })`. See [the complete example](examples/fast.mjs).

## Try it offline

You need Node 22.12+ and a current desktop Chromium or Chrome. From the source directory, run these commands.

```sh
node bin/feather.js run examples/forecast.mjs
node bin/feather.js snapshot --html examples/weather.html
node bin/feather.js batch < examples/jobs.jsonl
node --test examples/forecast.test.mjs
```

The first command renders a self-contained page, clicks **Tomorrow**, asserts the temperature and saves `forecast.png`. The second prints a compact accessibility tree. The third runs two independent jobs through a single browser. The last runs desktop and phone-width tests with Node's test runner.

Feather checks `FEATHER_CHROMIUM`, then `CHROME_PATH`, then common system locations and the Playwright desktop Chromium cache. Set an absolute path explicitly with `--executable` or `chromium.launch({ executablePath })` for other layouts, including Playwright project-local installs with `PLAYWRIGHT_BROWSERS_PATH=0`.

## Screenshots and scripts

```sh
feather screenshot http://localhost:3000 -o home.png --full-page
feather sweep :3000 --sizes 1440x900,390x844 --themes light,dark -o views
feather screenshot http://localhost:3000 --viewport 390x844 --dpr 2 \
  --wait-for '#ready' --selector main -o main.webp --quality 85
feather eval http://localhost:3000 'document.title'
feather snapshot http://localhost:3000 --max-chars 1200
feather pdf http://localhost:3000 -o page.pdf
printf '<h1>Hello</h1>' | feather screenshot --html - -o - > hello.png
```

Use `sweep` to capture multiple widths and themes after a single navigation. `:3000` is shorthand for `http://localhost:3000`. The CLI defaults to 1440×900 and 390×844 with the current color scheme. It prints a JSON list of files such as `views/390x844-dark.png`. In scripts, `await page.sweep({ directory, viewports, colorSchemes })` defaults to the current viewport. The page stays live. Resize handlers can change application state. Use the page exclusively during a sweep. Feather restores the viewport, scroll and configured theme on exit. If a variant fails, already saved images remain.

Use `--html FILE` instead of a URL for a self-contained document. This calls `setContent()` on a blank page. Serve a project over HTTP if it needs relative URLs, module imports or origin storage. `-o -` writes raw image or PDF bytes to stdout. File captures report the path and byte count. Use `--help` for the complete CLI.

A file passed to `feather run` exports a default function that receives a page. A return value is printed as JSON. Multiple files share a browser and each gets a fresh context. Node runs these scripts with normal host permissions.

```js
// search.mjs
import assert from 'node:assert/strict'

export default async page => {
  await page.goto('http://localhost:3000')
  await page.fill('#query', 'basil')
  await page.click('button[type=submit]')
  const results = page.locator('#results')
  await results.waitFor()
  assert.match(await results.innerText(), /basil/i)
  await page.screenshot({ path: 'results.png', selector: '#results' })
  return { title: await page.title() }
}
```

## A long-lived worker for agents

Start a subprocess once. Write one JSON object per line to stdin, flush, and read a single-line reply from stdout. Close stdin to shut down and clean up. See [the Python client](examples/session.py) for a working example using only the standard library.

- **`feather batch`** creates a fresh context and page per job. It waits for context disposal before reporting success. `--jobs N` allows 1–32 jobs in flight, default 1. Higher concurrency costs more memory. Use unique IDs and file paths because parallel replies may arrive out of order.
- **`feather session`** keeps one page, including its DOM, cookies and navigation state. Commands run sequentially. Omitting `html` and `url` acts on the current page. Start a new session for a different trust boundary.

For example, send these two lines to `feather session`.

```jsonl
{"id":1,"html":"<input><button onclick='this.textContent=42'>Go</button>","actions":[{"fill":"input","value":"abc"},{"click":"button"}]}
{"id":2,"actions":[{"evaluate":"document.querySelector('button').textContent"},{"evaluate":"document.querySelector('input').value"}]}
```

The replies are

```jsonl
{"id":1,"ok":true,"results":[null,null]}
{"id":2,"ok":true,"results":["42","abc"]}
```

Each job has an optional `id` (defaults to the nonblank line number), at most one of `url` or `html`, optional `waitUntil`, and a nonempty `actions` array. Local URLs such as `:5173/app` work in both workers. The CLI options `--wait-until` and `--wait-for` apply to every new URL or HTML input. A job’s `waitUntil` overrides the launch default. Batch accepts context options on each job. Session accepts changes to `viewport` and `timeout` that persist for subsequent commands. Set other options at launch.

| One action | Result |
| --- | --- |
| `{"fill":"#name","value":"Sam"}` | `null` |
| `{"type":"#name","value":" Lee","delay":10}` | `null`, sends individual keys |
| `{"check":"#news"}`, `{"uncheck":"#news"}`, `{"hover":"a"}` or `{"focus":"input"}` | `null` |
| `{"selectOption":"select","value":{"label":"Lisbon"}}` | Array of selected values |
| `{"dblclick":".item"}` | `null` |
| `{"inspect":["h1","#name",".error"]}` | Ordered CSS results for all three selectors in one browser call |
| `{"isVisible":"main"}` or `{"isChecked":"#news"}` | Boolean |
| `{"innerText":"h1"}`, `{"textContent":"p"}` or `{"inputValue":"input"}` | Text |
| `{"getAttribute":"a","name":"href"}` | Attribute value or `null` |
| `{"click":"button"}` or `{"press":"input","key":"Enter"}` | `null` |
| `{"waitFor":"#done","state":"visible","timeout":3000}` | `null` |
| `{"waitForURL":"http://localhost:3000/done"}` | `null` |
| `{"evaluate":"document.title"}` | JSON value |
| `{"snapshot":{"maxChars":1500}}` | Compact accessibility text |
| `{"screenshot":{"path":"view.png","fullPage":true}}` | Path and byte count |
| `{"sweep":{"directory":"views","colorSchemes":["light","dark"]}}` | List of PNG paths, dimensions, themes and sizes |
| `{"pdf":{"path":"page.pdf","printBackground":true}}` | Path and byte count |

Use `inspect` when several small reads would otherwise take multiple round trips. Each entry has a match count and, if found, the first match’s text, visibility and applicable form fields. Missing matches return `{"count":0}` immediately. Use `waitFor` first if a control is still loading.

Add `"diagnostics":true` to a job to collect the final URL, main response status when available, console messages, page errors and failed requests, including when an action fails. The reply holds up to 20 entries per list and 512 characters per message. `omitted` counts excess entries. An HTTP error or console warning alone does not fail the job. Logs and page values may contain private data.

A failed job returns `{"id":1,"ok":false,"error":"..."}`. Remaining lines still run and the process exits nonzero after EOF. In a session a failed action can leave the form or page partially changed. Use only trusted job input. It can navigate the browser, evaluate page code and write local files.

## JavaScript and TypeScript

```js
import { chromium } from 'feather-cdp'

const browser = await chromium.launch()
try {
  for (const width of [390, 1280]) {
    await browser.withPage(async page => {
      const response = await page.goto('http://localhost:3000')
      if (!response?.ok()) throw new Error('HTTP ' + response?.status())
      await page.waitForSelector('main')
      await page.screenshot({ path: `home-${width}.png` })
    }, { viewport: { width, height: 800 } })
  }
} finally {
  await browser.close()
}
```

Use the [controls example](examples/controls.mjs) to run a complete form test with locators.

```js
await page.getByLabel('City').fill('Lisbon')
await page.getByRole('combobox', { name: 'Units' }).selectOption('Celsius')
await page.getByRole('button', { name: 'Save' }).click()
const receipt = page.getByText('Lisbon / c', { exact: true })
await receipt.screenshot({ path: 'receipt.png' })
const state = await page.inspect(['output', 'select', '.error'])
```

The [declarations](index.d.ts) list all methods and options. Both ESM imports and `require('feather-cdp')` work on the supported Node versions.

- **Lifetime.** `browser.withPage(fn, options)` closes its isolated page and context even when `fn` throws. `browser.newPage(options)` gives you the same isolation with manual `page.close()`. To share storage between pages, create a context with `browser.newContext(options)`, call `context.newPage()` and finish with `context.close()`. Browser, context and page support async disposal.
- **Emulation.** Options include `viewport` (default 1280 × 720), `deviceScaleFactor`, `isMobile`, `hasTouch`, `locale`, `timezoneId`, `colorScheme`, `userAgent`, `extraHTTPHeaders` and `baseURL`.
- **Navigation.** `goto`, `reload`, `setContent` and `waitForURL` accept `waitUntil` values `load` (default), `domcontentloaded`, `networkidle` (Chromium's lifecycle event) and `commit`. Prefer an application-specific selector for readiness. `goto` and `reload` return a small HTTP response summary when available, otherwise `null`. HTTP 404 is a response. Network failures reject.
- **Interactions.** CSS locators requery the top document and require one match unless you select `.first()`, `.last()` or `.nth(i)`. Page shortcuts use the first match. Actions recheck readiness when the DOM changes and on a timer, then send native Chromium input. For a click that navigates, explicitly await the new URL, for example `await Promise.all([page.waitForURL(/done$/), page.click('a')])`. URL strings match exactly. Use a regular expression or predicate for patterns.
- **Locators.** Use `getByText`, `getByLabel`, `getByRole`, `getByTestId`, `getByAltText`, `getByPlaceholder` or `getByTitle`. Text can be a regular expression. Strings match a case-insensitive substring unless `exact: true` is set. Test IDs match the complete `data-testid`. The role helper covers common explicit and implicit HTML roles and names. Use `locator.evaluate` for a single element or `locator.evaluateAll` for all matches. Both return values by copy.
- **Input.** Use `fill` to replace a value, `type` or `pressSequentially` for individual key events and `press` for a shortcut such as `ControlOrMeta+a`. `page.keyboard` and `page.mouse` also support direct input, including held modifiers, dragging and wheel events.
- **JavaScript.** `evaluate(fn, ...args)` sends the function source and data to the page, awaits promises and returns values by copy. Pass JSON-compatible arguments explicitly. Closures over Node variables and DOM handles do not travel with the function. String expressions execute as supplied. `waitForFunction(fn, arg, { timeout, polling })` returns the first truthy result. After the first check it waits 8, 12, then 20 ms between attempts, continuing at 40 ms. Set `polling` to use a fixed interval.
- **Observability.** Use `page.on('console', msg => console.log(msg.text()))`, `page.on('pageerror', ...)` and `page.on('dialog', ...)`. Unhandled dialogs are dismissed. A registered dialog listener must call `accept()` or `dismiss()`. `snapshot()` formats Chromium's accessibility tree, capped at 4,000 output characters by default.
- **Timeouts.** Navigation and element waits default to 10,000 ms. Set `timeout` on a context, use `page.setDefaultTimeout(ms)` or override a single wait. A separate `protocolTimeout` on launch defaults to 30,000 ms for CDP calls including evaluation. Zero disables the corresponding timer. A timeout doesn't undo page effects. Close the page to discard work.
- **Captures.** `screenshot()` returns a Buffer and optionally writes a path, creating parent directories. Choose PNG, JPEG or WebP. Pick one of `fullPage`, `selector` or a document-coordinate `clip` in CSS pixels. `scale: 'css'` produces one pixel per CSS pixel. Default output uses device pixels. `omitBackground`, `optimizeForSpeed` and `waitForFonts` control capture behavior. The 32-million-pixel default guard is configurable via `maxPixels`. It bounds requested dimensions. Chromium's total memory use can still exceed that size. `pdf()` accepts `Page.printToPDF` options (paper sizes in inches), `path` and `waitForFonts`.

### Chromium compatibility

Feather runs the actual browser. Rendering, JavaScript, fonts, codecs, GPU support, enterprise policies and network access depend on that build and host. The convenience API covers common Playwright-style calls. Locator matching is limited to the top document and common HTML semantics. It does not traverse shadow roots or implement the full accessible-name algorithm. Scripts using Playwright Test fixtures, custom selector engines, frame locators, tracing or existing tabs attached through CDP need adaptation.

Direct CDP access exposes the installed browser's protocol. For example, read layout metrics or observe request failures without a separate client.

```js
page.on('cdp', (method, params) => {
  if (method === 'Network.loadingFailed') console.error(params.errorText)
})
const { cssContentSize } = await page.send('Page.getLayoutMetrics')
const version = await browser.send('Browser.getVersion')
```

Use `browser.send(method, params, sessionId)` for other attached targets. Browser-level `cdp` events include the session ID. Direct commands that change emulation or detach targets can invalidate the driver's tracked state.

For a dedicated existing automation browser, use `chromium.connectOverCDP(endpoint)` or `--connect` with a trusted browser WebSocket URL or HTTP origin that serves `/json/version`. Closing an attached client releases its own contexts and disconnects. The host browser stays open. A debugging endpoint grants control of the browser, so keep it private.

### Operating notes

Use an unprivileged account and keep Chromium sandboxing enabled. If a restricted shell prevents startup, use a host that permits Chromium's normal process and socket setup. `--no-sandbox` or `chromiumSandbox: false` disables an important protection. In containers, use a process reaper such as Docker's `--init` so exited Chromium helpers are collected. Browser contexts separate web storage but aren't a security boundary for mutually untrusted users.

## Verification

From the source tree, run `npm test` for the browser and CLI suite. It uses local fixtures and needs no network access beyond loopback. See [the benchmarks](https://github.com/yungibly/feather/tree/main/bench) for the Playwright comparison and how to reproduce it. Only that comparison needs Playwright.
