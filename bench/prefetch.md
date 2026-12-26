# Alternating job settings

Feather 0.4 can apply a new base URL, HTTP headers and color scheme to an unused preloaded page. This saves the cost of starting another renderer when these settings change. Every job still owns a fresh context. Changes to settings such as device scale still discard the spare.

## Results

Feather 0.4 completed **1.53× as many jobs per second as 0.3** and **1.92× as many as Playwright** on this alternating workload. All 216 paired PNGs were byte-identical. These [measurements](results/v0.4-prefetch.json) cover three rounds of 36 timed jobs per driver. The order rotated so each driver ran first once.

| Driver | Jobs/s by round | Median jobs/s | CPU ms/job |
| --- | --- | ---: | ---: |
| Feather 0.4.0 | 14.90, 15.77, 14.42 | 14.90 | 167 |
| Feather 0.3.0 | 9.71, 9.46, 10.30 | 9.71 | 235 |
| Playwright 1.62.1 | 8.00, 7.75, 7.73 | 7.75 | 252 |

The host ran Node 24.22.3 and Chrome Headless Shell 151.0.7922.34 with a four-CPU quota and 16 GiB memory limit. CPU per job divides the total cgroup CPU time by 108 jobs for each driver. A run with constant options already uses the spare on Feather 0.3, so this improvement is specific to changing settings.

## What the test measures

The [benchmark](prefetch.js) reuses one sandboxed Chrome Headless Shell per trial. Every job opens a new context, navigates to a relative URL on a loopback server, fills and submits the [trusted-input form](fixture.js), checks the result, captures an 800 × 450 PNG in memory and closes the context. The base URL changes every job. Odd jobs request a dark color scheme and include a unique header. Even jobs request light mode and omit the header.

The server checks the header and rejects incoming cookies. The client checks the resolved URL, cookie, empty local storage, color scheme, saved text and Chromium context ID. Each ID must be unique. All drivers use the same compositor flags and standard PNG compression. After each round every Feather 0.4 PNG must match both earlier Feather and Playwright byte for byte.

Playwright starts preparing the next blank page using that job's exact settings. Both Feather versions use `prefetch: true`, which predicts the next settings from the current job. The first spare starts during timing. The harness excludes browser startup, three warmup jobs, spare teardown and cross-driver PNG comparison. CPU counters include all work in the shared Linux cgroup.

## Reproduce on Linux

Use a quiet cgroup v2 environment with finite CPU and memory limits. Run from the repository root with the `v0.3.0` tag available.

```sh
npm install --no-save --package-lock=false playwright@1.62.1
npx --no-install playwright install chromium-headless-shell
previous="$(mktemp -d)"
git archive v0.3.0 | tar -x -C "$previous"
node bench/prefetch.js --baseline "$previous" --jobs 36 --rounds 3
```

Use `--executable PATH` to select the same installed Chromium for all three drivers.
