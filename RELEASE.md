Feather 0.5.0 speeds up common agent operations and adds an optional binary connection to local Chromium for large transfers. The CLI and JavaScript driver still have zero runtime package dependencies.

## Install or upgrade

```sh
brew install yungibly/tap/feather
feather --version
feather guide
```

For an existing Homebrew installation run `brew update && brew upgrade feather`. Use a local Chrome or Chromium installation, or add `--shell` to select Chrome Headless Shell.

For a JavaScript project with Node 22.12 or later, install the attached package.

```sh
npm install https://github.com/yungibly/feather/releases/download/v0.5.0/feather-cdp-0.5.0.tgz
```

## What changed since 0.4.0

- **Mixed device jobs** can now use one spare across desktop and mobile settings. Chromium still creates a fresh context for every job. Alternating profiles completed 29% more jobs per second and used 21% less CPU time per job in the device test.
- **Device setup** verifies touch emulation before handing over a page. If Chromium temporarily loses the capture surface, a viewport or fixed-clip screenshot can retry once while the document and viewport stay unchanged.
- **DOM queries** send smaller scripts. A named button lookup on a 1,500-row page took 7.2 ms, down from 28.3 ms. Default waits check sooner for quick UI updates. Explicit polling intervals still work.
- **Fast mode** groups native double-clicks and keyboard shortcuts without explicit delays. A verified double-click took 1.5 ms, down from 10.3 ms. Waiting for a flag set by a 4 ms timer took 10.3 ms, down from 42.9 ms.
- **Large transfers** can use `--binary-pipe` or `chromium.launch({ binaryPipe: true })`. A 1920 × 1080 high-entropy PNG took 311 ms to capture and write, down from 453 ms. JPEG took 84 ms, down from 105 ms. All files matched byte for byte. The default JSON pipe remains preferable for many small commands and older Chromium builds.

## Whole-job performance

In three ten-second trials with matched compositor flags, one prefetched blank page and standard PNG compression, Feather completed a median **206 isolated form jobs**, compared with **213 in 0.4.0** and **89 for Playwright**. That's 2.31× Playwright and a 3% drop from 0.4.0 on this run. A multi-step checkout completed **120 jobs** against **115 in 0.4.0** and **46 for Playwright**. All 1,374 paired PNGs across both workloads matched exactly.

Tests used the same sandboxed Chrome Headless Shell under a four-CPU quota and 16 GiB memory limit. Fast mode changes frame pacing, compositing and default PNG compression. Leave it off for timing-sensitive pages. Scripts using Playwright-specific fixtures, tracing, frame locators or full accessible-name matching need adaptation.

See the [guide](https://github.com/yungibly/feather/blob/v0.5.0/GUIDE.md), [API](https://github.com/yungibly/feather/blob/v0.5.0/README.md) and [benchmarks with raw results](https://github.com/yungibly/feather/tree/v0.5.0/bench).
