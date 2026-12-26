# Warm Chromium throughput, Feather 0.2.0

Both drivers launched Chromium **once per trial** and ran three warmup jobs before timing. The workload was the same [form, click, read and screenshot job](fixture.js) used in the original benchmark. Each trial had 10 seconds under the same Linux CPU and memory limits.

## Verified jobs

The numbers in parentheses are the three trial counts. Ratios use the median count for each driver. The links open the raw results, including resource counters.

| Browser and lifetime | Optimizations | Playwright | Feather | Ratio |
| --- | --- | ---: | ---: | ---: |
| [Headless Shell, new context](results/shell-isolated.json) | Feather fast mode and one spare | 66 (66, 67, 65) | 217 (217, 226, 215) | **3.29×** |
| [Headless Shell, new context](results/shell-standard-png.json) | Same, standard PNG compression with 186 byte-identical pairs | 63 (57, 63, 66) | 217 (211, 219, 217) | **3.44×** |
| [Headless Shell, new context](results/shell-isolated-matched.json) | Both prepare a spare and use matching compositor flags | 81 (75, 90, 81) | 221 (221, 226, 155) | 2.73× |
| [Headless Shell, shared page](results/shell-page-matched.json) | Matching compositor flags, no spares | 154 (154, 164, 153) | 521 (506, 521, 544) | **3.38×** |
| [Desktop Chromium, new context](results/warm-isolated.json) | Feather fast mode, no spares | 29 (27, 29, 30) | 46 (44, 46, 47) | 1.59× |
| [Desktop Chromium, shared page](results/warm-page.json) | Feather fast mode, no spares | 141 (141, 135, 143) | 421 (378, 421, 425) | 2.99× |

**New context** means both drivers create and dispose a browser context and page per job. A spare is one unused, fully initialized blank page with its own new context. Preparation starts during the first timed job, never during warmup. Only one submitted job is outstanding. At most one spare is reserved. Used contexts are never recycled.

**Shared page** means both drivers reuse one context and page. Each job writes the HTML again, runs all actions, saves a new PNG and returns a unique response. This mode is appropriate for related jobs that trust each other. Storage and JavaScript globals can persist across commands.

The primary comparison uses the normal Playwright 1.62.1 API, its headless browser build and its default rendering flags. Feather adds software compositing and disables frame pacing in fast mode. The **matching compositor** controls also pass `--disable-frame-rate-limit --disable-gpu-vsync --disable-gpu-compositing` to Playwright. The matching spare control additionally implements the same one-page lookahead for Playwright. Each driver still uses its own automation and PNG encoding implementation. Timings are host-specific. Large images, animation, expensive page scripts and remote navigation can all change these ratios.

## CPU and memory

Node 24.22.3, Linux x64. A single cgroup v2 enforced `cpu.max = 400000 100000` (four CPU cores of quota) and `memory.max = 17179869184` (16 GiB). Both workers and their browser trees inherited these limits. The harness checks worker membership and verifies the limits before and after each trial. The drivers run serially, alternating which goes first. No OOM kills occurred.

Within each row both used the same sandboxed browser executable. The Headless Shell rows used Chrome Headless Shell 151.0.7922.34 from Playwright. The desktop rows used system Chromium 156.0.8078.79. The two browser builds are separate experiments.

| New context, Headless Shell, stock Playwright comparison | Playwright | Feather |
| --- | ---: | ---: |
| Median CPU seconds consumed per 10 s trial | 12.35 | 26.75 |
| Aggregate CPU time per completed job | 186.7 ms | 121.4 ms |
| Median sampled peak cgroup memory | 723.6 MiB | 622.5 MiB |
| Mean PNG size | 11,310 B | 17,589 B |

Feather used more of the available CPU quota during the trial and less CPU time per job. CPU counters include the entire group, including the coordinator, browser, any background work and the final in-flight job. Memory samples use the same scope at 50 ms intervals and include file cache. Those samples can miss brief peaks.

## Checks

Every job loads the same local form at 800 × 450, fills a unique value, submits it with a native mouse click, evaluates the output and writes a PNG to disk. The coordinator checks the job ID, saved text, PNG signature, dimensions, file length and end marker. It rejects consecutive duplicate images. The first warmup also decodes the page's trusted-submit success color. Results arriving after the deadline are validated but excluded from the job count.

With `--compare`, the harness compares every common completed job ID between drivers after timing. It checks bytes first and uses `pngjs` to compare all decoded RGBA pixels when compression differs. The primary run matched all 198 pairs. Fast compression produced files about 55% larger. For exact compressed-byte comparisons use `--standard-png --compare`. The benchmark aborts on a mismatch.

## Reproduce on Linux

Use a cgroup v2 with finite limits. Run on a quiet machine and use an init process that collects exited Chromium helpers in containers. From the source directory, install the optional benchmark dependencies and browser.

```sh
npm install --no-save --package-lock=false playwright@1.62.1 pngjs@7.0.0
npx --no-install playwright install chromium-headless-shell

node bench/warm.js --shell --mode isolated --prefetch feather --compare --json
node bench/warm.js --shell --mode isolated --prefetch both --matched --compare --json
node bench/warm.js --shell --mode page --matched --compare --json
node bench/warm.js --shell --mode isolated --prefetch feather --standard-png --compare --json
node bench/warm.js --mode isolated --compare --json
node bench/warm.js --mode page --compare --json
```

Defaults are `--budget 10 --rounds 3`. Use `--executable PATH` to choose a particular binary for both drivers. Only the benchmark needs Playwright or pngjs. [Earlier launch and driver-only measurements](v0.1.md) describe Feather 0.1.0 and include browser startup in the measured time.
