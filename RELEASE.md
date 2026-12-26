Feather runs headless screenshots, scripts and tests on a real Chromium engine. This first public release includes a dependency-free Node driver, TypeScript declarations and a CLI.

## Install

```sh
brew install yungibly/tap/feather
feather guide
printf '<h1>Hello</h1>' | feather screenshot --html - -o hello.png
```

Use an installed Chrome or Chromium. For the optional Headless Shell, run `npx playwright@1.62.1 install chromium-headless-shell` once.

For a local JavaScript project with Node 22.12 or later, install the attached archive.

```sh
npm install https://github.com/yungibly/feather/releases/download/v0.3.0/feather-cdp-0.3.0.tgz
```

## Highlights

- Run independent jobs in a single browser with `feather batch --shell --fast --prefetch`. Each job gets its own clean context. Use `feather session` for related commands on one live page.
- Capture four responsive views with `feather sweep :5173 --sizes 1440x900,390x844 --themes light,dark`. The application loads once.
- Run assertions with `feather run check.mjs`. Wait for dynamic UI, send native input and inspect the accessibility tree.
- Access the browser's Chrome DevTools Protocol directly. The convenience API covers common Playwright-style operations. Scripts using Playwright-specific fixtures or selectors need adaptation.

Fast mode changes frame pacing, compositing and PNG compression. Leave it off for timing-sensitive tests. See [the guide](https://github.com/yungibly/feather/blob/v0.3.0/README.md) and [benchmarks with raw results](https://github.com/yungibly/feather/tree/v0.3.0/bench) for details.
