Feather 0.4.0 speeds up agent scripts and adds common Playwright-style controls. The Node driver uses your installed Chromium and has no runtime package dependencies. The CLI starts no background service.

## Install

```sh
brew install yungibly/tap/feather
feather --version
feather guide
```

For an existing Homebrew installation run `brew update && brew upgrade feather`. Use a local Chrome or Chromium installation, or add `--shell` to select Chrome Headless Shell.

For a JavaScript project with Node 22.12 or later, install the attached package.

```sh
npm install https://github.com/yungibly/feather/releases/download/v0.4.0/feather-cdp-0.4.0.tgz
```

## New in this release

- Read several CSS selectors in one browser call with `page.inspect(['h1', 'button'])` or a JSON `inspect` action.
- Add `"diagnostics":true` to a batch or session job to receive bounded console output, page errors and failed requests.
- Find controls by role, label, text, placeholder or test ID. Select options, send keyboard and mouse events, and capture a locator directly.
- Use `--prefetch` across changes to base URL, headers, color scheme, viewport and timeout. Only an unused page can be handed to a new job.
- Type with individual trusted key events in small groups in fast mode. In the 128-character test, time per field dropped from 206.5 ms in 0.3.0 to 49.1 ms.

## Performance and compatibility

With warm Chromium, Feather completed a median 219 isolated form and screenshot jobs in 10 seconds against 60 for stock Playwright (3.65×). Both ran under four CPUs of quota and a 16 GiB memory limit. All 184 paired images matched pixel for pixel. Giving both drivers the same compositor flags, prefetch and standard PNG compression yielded 194 versus 83 jobs (2.34×). Results depend on workload and hardware.

Fast mode changes frame pacing, compositing and PNG compression. Leave it off for timing-sensitive pages. Feather implements common Playwright-style operations and provides raw CDP access. Tests that depend on Playwright-specific features such as frame locators, tracing, full accessible-name matching or fixtures need adaptation.

See the [guide](https://github.com/yungibly/feather/blob/v0.4.0/GUIDE.md), [API](https://github.com/yungibly/feather/blob/v0.4.0/README.md) and [benchmarks with raw results](https://github.com/yungibly/feather/tree/v0.4.0/bench).
