# Feather agent guide

Use desktop Chrome or Chromium for normal browser behavior. Set FEATHER_CHROMIUM
to its executable if auto-discovery fails. Keep the sandbox enabled.

## Capture a local app

    feather screenshot :5173 --wait-for main -o home.png
    feather sweep :5173 --sizes 1440x900,390x844 --themes light,dark -o views
    feather snapshot :5173 --max-chars 1800
    feather eval :5173 'document.title'
    printf '<h1>Ready</h1>' | feather screenshot --html - -o ready.png

The sweep loads the URL once, resizes one page and prints the list of PNGs.
It preserves form input across sizes. Add --full-page for long pages.
Use an HTTP server for relative assets. Use --html for self-contained markup.

## Keep Chromium warm

Run feather batch as a subprocess. Send one JSON object followed by a newline
and read one reply per job. Each job gets a separate browser context.

    {"id":1,"html":"<h1>First</h1>","actions":[{"screenshot":{"path":"one.png"}}]}
    {"id":2,"url":"http://localhost:5173","actions":[{"waitFor":"main"},{"evaluate":"document.title"}]}

Use feather session to keep one page across commands instead.

    {"id":1,"html":"<input><button onclick='this.textContent=42'>Go</button>","actions":[{"fill":"input","value":"abc"},{"click":"button"}]}
    {"id":2,"actions":[{"evaluate":"document.querySelector('button').textContent"},{"screenshot":{"path":"done.png"}}]}

Use inspect for several immediate CSS reads in a single browser call. A
missing selector has count 0. Add diagnostics for the URL, HTTP status,
console output, page errors and failed requests.

    {"id":3,"diagnostics":true,"actions":[{"inspect":["input","button","output"]}]}

Use type for individual key events. Other available actions include hover,
focus, dblclick, check, uncheck, selectOption, inputValue, isVisible, isChecked,
innerText, textContent and getAttribute.

Read ok and results or error. Close stdin to shut down. Only accept trusted
jobs and scripts. They can write local files and control the browser.

## Throughput

    npx playwright@1.62.1 install chromium-headless-shell
    feather batch --shell --fast --prefetch < jobs.jsonl
    feather sweep :5173 --shell --fast --themes light,dark

The optional shell is a separate Chromium build. Skip the install if it is
already available. Prefetch prepares one unused context ahead. Use --jobs 2
for concurrent batch jobs with distinct paths and IDs, allowing replies out
of order. Fast mode changes frame timing and PNG compression. Leave it off
for animations, GPU features or timing tests.

For large image files or script payloads, try `--binary-pipe` with a recent
local Chromium. This leaves rendering and compression unchanged. Keep the
default JSON pipe for small jobs and omit the flag with `--connect`.

## Tests and scripts

Save the following as check.mjs and run feather run check.mjs.

    import assert from 'node:assert/strict'
    export default async page => {
      await page.setContent('<button onclick="this.textContent=42">Go</button>')
      await page.getByRole('button', { name: 'Go' }).click()
      assert.equal(await page.locator('button').innerText(), '42')
      return { passed: true }
    }

Run feather --help for CLI options. See https://github.com/yungibly/feather
for the library API, browser setup and benchmark results.
