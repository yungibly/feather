# Alternating job settings

## Desktop and mobile in Feather 0.5

Feather 0.5 prepares one blank page in a fresh context and applies each job's device settings when that job takes the page. Previous versions discarded the spare when the device profile changed. No two jobs use the same context.

In the [alternating device test](results/v0.5-prefetch.json), Feather 0.5 completed **1.29× as many jobs per second as 0.4** and **1.68× as many as Playwright**. It used 23.8% less CPU time per job than 0.4. All 216 paired PNGs were byte-identical.

| Driver | Jobs/s by round | Median jobs/s | CPU ms/job |
| --- | --- | ---: | ---: |
| Feather 0.5.0 | 12.79, 11.97, 11.32 | 11.97 | 196 |
| Feather 0.4.0 | 7.97, 9.40, 9.28 | 9.28 | 257 |
| Playwright 1.62.1 | 7.13, 7.20, 7.08 | 7.13 | 264 |

The [benchmark](prefetch.js) alternates between a touch-enabled phone at 400 × 450 CSS pixels with a device scale of 2 and a desktop at 800 × 450 with a scale of 1. It changes the user agent, language, time zone, color scheme, base URL and extra HTTP header each time. A loopback server checks the request headers. Each job verifies browser settings in the page, submits a [form](fixture.js) using trusted input and captures an 800 × 900 or 800 × 450 PNG in memory. The test also checks the submission result, image dimensions, cookie, empty local storage and unique Chromium context ID.

Each driver ran three rounds of 36 timed jobs, rotating the order each round. Each trial reused one sandboxed Chrome Headless Shell 151.0.7922.34 with the same compositor flags and standard PNG compression. Playwright prepared a spare using the next job's exact settings. Both Feather versions used `prefetch: true` without advance knowledge of the next job. Timing includes the first prefetch and excludes browser startup, three warmup jobs, final spare disposal and cross-driver PNG comparison.

The host ran Node 24.22.3 with a four-CPU quota and 16 GiB memory limit. CPU per job divides total cgroup CPU time during the trials by the 108 timed jobs per driver. These results measure profiles that change every job. For a fixed profile see the [isolated form benchmark](README.md).

### Reproduce on Linux

Run from the repository root with the `v0.4.0` tag available and finite cgroup v2 CPU and memory limits.

```sh
npm install --no-save --package-lock=false playwright@1.62.1
npx --no-install playwright install chromium-headless-shell
previous="$(mktemp -d)"
git archive v0.4.0 | tar -x -C "$previous"
node bench/prefetch.js --devices --baseline "$previous" --jobs 36 --rounds 3
```

## Headers, URLs and color schemes in Feather 0.4

Feather 0.4 introduced support for changes to the base URL, HTTP headers and color scheme on a prefetched page. This earlier test keeps the device settings fixed.

Feather 0.4 completed **1.53× as many jobs per second as 0.3** and **1.92× as many as Playwright** on this alternating workload. All 216 paired PNGs were byte-identical. These [measurements](results/v0.4-prefetch.json) cover three rounds of 36 timed jobs per driver. The order rotated so each driver ran first once.

| Driver | Jobs/s by round | Median jobs/s | CPU ms/job |
| --- | --- | ---: | ---: |
| Feather 0.4.0 | 14.90, 15.77, 14.42 | 14.90 | 167 |
| Feather 0.3.0 | 9.71, 9.46, 10.30 | 9.71 | 235 |
| Playwright 1.62.1 | 8.00, 7.75, 7.73 | 7.75 | 252 |

The host ran Node 24.22.3 and Chrome Headless Shell 151.0.7922.34 with a four-CPU quota and 16 GiB memory limit. CPU per job divides the total cgroup CPU time by 108 jobs for each driver. A run with constant options already uses the spare on Feather 0.3, so this improvement is specific to changing settings.

### What the test measures

The [benchmark](prefetch.js) reuses one sandboxed Chrome Headless Shell per trial. Every job opens a new context, navigates to a relative URL on a loopback server, fills and submits the [trusted-input form](fixture.js), checks the result, captures an 800 × 450 PNG in memory and closes the context. The base URL changes every job. Odd jobs request a dark color scheme and include a unique header. Even jobs request light mode and omit the header.

The server checks the header and rejects incoming cookies. The client checks the resolved URL, cookie, empty local storage, color scheme, saved text and Chromium context ID. Each ID must be unique. All drivers use the same compositor flags and standard PNG compression. After each round every Feather 0.4 PNG must match both earlier Feather and Playwright byte for byte.

Playwright starts preparing the next blank page using that job's exact settings. Both Feather versions use `prefetch: true`, which predicts the next settings from the current job. The first spare starts during timing. The harness excludes browser startup, three warmup jobs, spare teardown and cross-driver PNG comparison. CPU counters include all work in the shared Linux cgroup.

### Reproduce on Linux

Run from a checkout of `v0.4.0` with the `v0.3.0` tag available and finite cgroup v2 CPU and memory limits.

```sh
npm install --no-save --package-lock=false playwright@1.62.1
npx --no-install playwright install chromium-headless-shell
previous="$(mktemp -d)"
git archive v0.3.0 | tar -x -C "$previous"
node bench/prefetch.js --baseline "$previous" --jobs 36 --rounds 3
```

Use `--executable PATH` to select the same installed Chromium for all three drivers.
