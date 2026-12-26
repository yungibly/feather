# Feather 0.4.0 benchmarks

All results below use the same sandboxed Chrome Headless Shell 151.0.7922.34 on Linux x64 with Node 24.22.3 and Playwright 1.62.1. Both drivers run in the same cgroup v2 with a four-core quota and a 16 GiB memory limit. Each timed trial reuses Chromium. The workloads run on local fixtures.

## Isolated form submissions with screenshots

| Three trials, 10 seconds each | Playwright jobs | Feather jobs | Median ratio | Matching PNG pairs |
| --- | ---: | ---: | ---: | ---: |
| [Stock Playwright, optimized Feather](results/v0.4-warm.json) | 60, 65, 59 | 231, 218, 219 | 219 / 60 = **3.65×** | 184 pixel-identical |
| [Matched compositor, prefetch, standard PNG](results/v0.4-strict.json) | 83, 82, 86 | 187, 194, 202 | 194 / 83 = **2.34×** | 251 byte-identical |

The [coordinator](warm.js) alternates driver order, checks worker membership and limits, and rejects runs with an OOM kill. Each [worker](warm-worker.js) warms up three times, then handles one request at a time. Each job creates a fresh context, loads a [form](fixture.js), fills a unique value, clicks Save, verifies trusted events via the saved result, writes an 800 × 450 PNG and disposes the context. Replies and file checks have to complete before the deadline. Duplicate consecutive images fail the trial. Every common job ID is compared after timing.

The first comparison uses standard Playwright and Feather's `fast` mode with a single unused page prepared in advance. In the second both drivers prefetch from the first timed job and use matching compositor flags. Both use ordinary lossless PNG compression. Fast mode can change animation timing and file size. Other hardware, desktop Chromium, remote sites or graphics-intensive pages can change these ratios.

Across the first series Feather used 122 ms of cgroup CPU time per completed job, compared with 206 ms for Playwright. This divides total CPU usage by total completions. The counters include other work in the cgroup and the last in-flight job that exceeded each deadline. These figures do not imply lower absolute memory usage.

## Individual operations

- **Typing** took 49.1 ms for a 128-character field in Feather 0.4.0, compared with 206.5 ms in 0.3.0 and 202.4 ms in Playwright. The [test](typing.js) verifies the full value and 384 trusted keydown, input and keyup events after each operation. Both Feather releases use fast mode. Playwright uses matching compositor flags. Medians use three rotated trials of 12 jobs. See [the raw results](results/v0.4-typing.json).
- [Reading twelve fields](inspect.md) measures the `inspect` action against sequential reads and equivalent hand-written grouped evaluations.
- [Alternating context options](prefetch.md) tests fresh contexts with different headers, base URLs and color schemes.

The form and typing benchmarks measure different tasks. A faster typing loop only helps when individual keys matter. Use `fill` for ordinary text replacement.

## Reproduce

Run the following from a checkout on Linux with finite cgroup v2 limits. The old package is only needed for release comparisons.

```sh
npm install --no-save --package-lock=false playwright@1.62.1 pngjs@7.0.0
npx --no-install playwright install chromium-headless-shell
node bench/warm.js --shell --mode isolated --prefetch feather --compare --json
node bench/warm.js --shell --mode isolated --prefetch both --matched --standard-png --compare --json
previous="$(mktemp -d)"
git archive v0.3.0 | tar -x -C "$previous"
node bench/typing.js --previous "$previous"
node bench/inspect.js --baseline "$previous/bin/feather.js"
```

For historical results see [0.3.0](v0.3.md), [0.2](v0.2.md), [0.1](v0.1.md) and the [large capture, delayed control and Fastshot comparisons](secondary.md).
