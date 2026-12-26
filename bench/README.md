# Feather 0.5.0 benchmarks

These tests compare Feather 0.5.0 with **0.4.0 and Playwright 1.62.1** on Linux x64. All three use the same sandboxed Chrome Headless Shell 151.0.7922.34, Node 24.22.3, four CPUs of quota and 16 GiB of memory. The drivers share the same compositor flags. Captures use standard PNG compression or the same JPEG quality. Each timed trial reuses its browser. All fixtures are local.

## Complete jobs

| Workload | Feather 0.5 | Feather 0.4 | Playwright | 0.5 vs 0.4 | 0.5 vs Playwright |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Form submissions in 10 s](results/v0.5-strict.json) | 206 | 213 | 89 | 0.97× | 2.31× |
| [Checkouts in 10 s](results/v0.5-checkout.json) | 120 | 115 | 46 | 1.04× | 2.61× |
| [Alternating desktop and mobile jobs per second](prefetch.md) | 11.97 | 9.28 | 7.13 | 1.29× | 1.68× |

The [coordinator](warm.js) rotates the driver order over three rounds. The table uses the median of each driver's totals. After three warmups each [worker](warm-worker.js) starts with an empty prefetch slot and processes one request at a time. Every job gets a fresh context. Both drivers can prepare one unused page ahead. A result counts only after the actions, screenshot write, context disposal, reply and file checks finish within the deadline. The coordinator records cgroup limits and rejects OOM kills, unchanged consecutive PNGs and mismatches for any shared job ID.

- The [form](fixture.js) requires trusted input, a click and submission, a verified saved value and an 800 × 450 PNG. Job counts were 213, 204, 206 in 0.5 and 218, 213, 213 in 0.4. Playwright completed 89 in each round. All 623 comparisons to 0.4 and 267 to Playwright were byte-identical. This run measured 3% fewer jobs than 0.4. The fixed-profile workload remains dominated by Chromium renderer startup and capture.
- The [checkout](checkout.js) changes quantity, checks the total, fills a recipient, selects gift wrap, checks the order and saves a receipt. It uses the same browser settings, isolation, PNG write and deadline checks. All 484 paired receipts were byte-identical.
- The [device test](prefetch.js) uses a loopback server, alternates settings and captures in memory. Each round times 36 jobs per driver and checks isolation, headers and the rendered result. All 216 paired PNGs matched exactly. Preloading a blank target and applying the requested device profile once saved 24% of the cgroup CPU time per job compared with 0.4.

## Large captures

[Large image test](large.js) · [raw results](results/v0.5-large.json)

| Median capture and disk write | Feather 0.5 with binary pipe | Feather 0.4 | Playwright |
| --- | ---: | ---: | ---: |
| Standard PNG, 6.24 MB | 311 ms | 453 ms | 507 ms |
| JPEG quality 90, 1.71 MB | 84 ms | 105 ms | 146 ms |

Each driver and format ran in a fresh process with a warm 1920 × 1080 page. A colored patch changed before each capture of the high-entropy canvas. All seven PNGs and seven JPEGs matched byte for byte across drivers. The test compares returned bytes to the disk file and checks dimensions and changes between frames.

Only the 0.5 worker used `binaryPipe: true`. Chromium sends the encoded image directly over its local pipe, avoiding base64. This saved 31% of PNG time and 20% of JPEG time compared with 0.4. Small commands can be slower with the binary codec. The default is JSON. Peak Node RSS was 98 vs 107 MiB for PNG and 61 vs 59 MiB for JPEG in 0.5 and 0.4 respectively. This measure includes warmup and excludes Chromium.

## DOM operations and input

[Operation test](dom.js) · [raw results](results/v0.5-dom.json)

| Time in ms | Feather 0.5 | Feather 0.4 | Playwright |
| --- | ---: | ---: | ---: |
| One text read | 0.51 | 0.65 | 1.30 |
| Twelve concurrent text reads | 1.96 | 1.85 | 6.61 |
| Select all with the keyboard | 0.98 | 1.90 | 2.85 |
| Double-click a button | 1.50 | 10.34 | 18.21 |
| Wait for a flag set by a 4 ms timer | 10.29 | 42.88 | 16.74 |

Numbers are medians of three round means. Each round times 40 verified operations after three warmups on one page. The input tests verify native event counts and text selection. Feather groups complete undelayed gestures in fast mode. The wait includes arming the timer and uses each driver's default polling schedule.

Twelve parallel reads took 6% longer in 0.5 than in 0.4 in the short test. A [longer repeat](results/v0.5-reads.json) measured six rotated rounds of 240 operations. The same parallel read then took 1.14 ms in 0.5, 1.68 ms in 0.4 and 5.45 ms in Playwright. The single read took 0.56, 0.59 and 1.28 ms respectively.

## Large result lists

[Selector test](selectors.js) · [raw results](results/v0.5-selectors.json)

| Locator count in ms | Feather 0.5 | Feather 0.4 | Playwright |
| --- | ---: | ---: | ---: |
| Button by name | 7.16 | 28.33 | 51.75 |
| Link by name | 5.04 | 19.16 | 56.81 |
| Textbox by role | 1.48 | 9.99 | 13.37 |
| Label | 2.81 | 3.97 | 10.79 |
| Test ID | 1.90 | 3.73 | 5.97 |
| Exact text | 12.91 | 42.04 | 37.17 |
| Nested text | 12.80 | 40.98 | 33.44 |
| Repeated text | 7.83 | 44.58 | 41.26 |
| Absent text | 17.59 | 50.54 | 43.62 |

Each measurement times a locator count on a 1,500-row result list and checks the number of matches. The table reports medians of seven calls after two warmups for each query. These results depend on the page structure. Feather covers common top-document selectors. Playwright supports additional cases including shadow roots and a broader accessible-name algorithm.

## Reproduce on Linux

Use a cgroup v2 host with finite CPU and memory limits. The following commands run in the repository root.

```sh
npm install --no-save --package-lock=false playwright@1.62.1 pngjs@7.0.0
npx --no-install playwright install chromium-headless-shell
previous="$(mktemp -d)"
git archive v0.4.0 | tar -x -C "$previous"

for scenario in form checkout; do
  node bench/warm.js --shell --mode isolated --scenario "$scenario" --prefetch both \
    --matched --standard-png --compare --baseline "$previous" --rounds 3 --budget 10 --json
done
node bench/prefetch.js --devices --baseline "$previous" --jobs 36 --rounds 3
node bench/large.js --shell --matched --standard-png --binary-pipe --baseline "$previous" --rounds 7
node bench/dom.js --previous "$previous"
node bench/dom.js --previous "$previous" --reads-only --rounds 6 --jobs 240
node bench/selectors.js --baseline "$previous" --shell --json
```

The [matched workflow](../.github/workflows/matched.yml) also runs the form, checkout and large captures on a GitHub runner. Machine speed, browser builds and host load affect results. For earlier comparisons see [0.4.0](v0.4.md), [0.3.0](v0.3.md), [0.2](v0.2.md) and [0.1](v0.1.md).
