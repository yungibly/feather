# Feather 0.3.0 benchmarks

The main test counts completed jobs in a fixed time, including checking the text and reading the file. Both clients use **warm Chromium**. See also the [delayed controls, large captures and Fastshot comparisons](secondary.md). All figures come from local fixtures on one host.

## Completed jobs per 10 seconds

Linux x64, Node 24.22.3, Playwright 1.62.1, Chrome Headless Shell 151.0.7922.34. Both drivers launched the same sandboxed executable in the same Linux cgroup v2 with a four-core CPU quota (`cpu.max = 400000 100000`) and 16 GiB memory limit. The [coordinator](warm.js) checks limits and worker membership, alternates driver order and rejects trials with an OOM kill.

Each [worker](warm-worker.js) launched one browser ahead of timing and ran three warmups. The coordinator sent one request at a time. Each job loaded a [form](fixture.js), filled a unique value, clicked Save, checked the result and wrote an 800 × 450 PNG. Both drivers created and disposed a fresh browser context per request, except for the shared-page test.

A job counts only if the reply, text and PNG file checks completed before the deadline. Consecutive duplicate images fail the run. The first warmup checks a trusted-submit color. After timing, the harness compares every common job ID, decoding each pixel with `pngjs` if the bytes differ. Standard compression requires byte-for-byte agreement.

### Final trials

Saved text requires trusted input, click and submit events on every job. The deferred form begins with Save disabled. It enables the button after a 4–15 ms timer triggered by input. Ratios compare median completed counts across three rounds.

| Mode | Playwright jobs | Feather jobs | Ratio | PNG pairs |
| --- | ---: | ---: | ---: | ---: |
| [Stock, isolated](results/release-trusted.json) | 66 (69, 61, 66) | 216 (216, 223, 183) | 3.27× | 196 pixel-identical |
| [Strict, isolated](results/release-strict.json) | 89 (89, 85, 89) | 205 (205, 194, 214) | 2.30× | 263 byte-identical |
| [Strict, isolated with delayed button](results/release-deferred.json) | 88 (91, 84, 88) | 184 (190, 176, 184) | 2.09× | 263 byte-identical |

Stock Playwright uses its standard Chromium launch settings, with sandboxing enabled. Feather uses `fast: true` and prepares one spare, an unused context with a blank page. Preparation starts during the timed section. Used contexts never go back into the pool. The strict controls give Playwright the same prefetch and compositor flags (`--disable-frame-rate-limit --disable-gpu-vsync --disable-gpu-compositing`) and require both drivers to use standard PNG compression.

### Initial release candidate

The earlier fixture checked saved text and the submit indicator without requiring every event to be trusted. Matching settings here means both drivers used the same compositor flags and the same prefetch strategy, with Feather's fast PNG encoder enabled. The shared-page test reused the same page and context and replaced the HTML every job. Use it for related tasks that can share browser state.

| Mode | Playwright jobs | Feather jobs | Ratio | PNG pairs |
| --- | ---: | ---: | ---: | ---: |
| [Stock, isolated](results/release-shell-isolated.json) | 67 (68, 67, 65) | 205 (213, 205, 195) | 3.06× | 200 pixel-identical |
| [Stock, isolated, standard PNG](results/release-standard-png.json) | 66 (62, 66, 67) | 188 (123, 206, 188) | 2.85× | 195 byte-identical |
| [Matching settings, isolated](results/release-matched.json) | 87 (87, 88, 74) | 228 (228, 243, 209) | 2.62× | 249 pixel-identical |
| [Matching settings, shared page](results/release-page.json) | 163 (159, 166, 163) | 527 (527, 523, 565) | 3.23× | 488 pixel-identical |

The initial standard PNG series had a slow first round with other activity in the cgroup. All three rounds are included.

## Resource usage

| Final stock comparison | Playwright | Feather |
| --- | ---: | ---: |
| Median CPU seconds per 10 s trial | 13 s | 28.37 s |
| Aggregate CPU time per completed job | 200.1 ms | 138.9 ms |
| Median sampled peak cgroup memory | 844.9 MiB | 795.7 MiB |
| Mean PNG size | 11308 B | 17577 B |

Feather used more of the available CPU quota per second but less CPU per completed job. Resource counters cover the entire group, including file cache, background work and the last late job. That job never counts toward throughput. Memory sampling at 50 ms can miss brief peaks. The faster lossless encoder produced about 55% larger files on this fixture.

These experiments use the JavaScript APIs in equivalent Node workers. Each driver brings its own input checks and browser configuration. Results for GPU rendering, animations, remote navigation and the full desktop build can differ substantially. See [the previous comparison including desktop Chromium](v0.2.md) and [earlier startup measurements](v0.1.md).

## Reproduce on Linux

Use a quiet cgroup v2 host with finite limits and a process reaper such as Docker's `--init` in containers. Only the comparisons need Playwright and pngjs.

```sh
npm install --no-save --package-lock=false playwright@1.62.1 pngjs@7.0.0
npx --no-install playwright install chromium-headless-shell

node bench/warm.js --shell --mode isolated --prefetch feather --compare --json
node bench/warm.js --shell --mode isolated --prefetch both --matched --standard-png --compare --json
node bench/warm.js --shell --mode isolated --prefetch both --matched --standard-png --deferred --compare --json
node bench/warm.js --shell --mode page --matched --compare --json
```

Defaults are `--budget 10 --rounds 3`. Use `--executable PATH` to choose a specific binary for both drivers. The initial fixture is available in [the earlier commit](https://github.com/yungibly/feather/blob/60fc2be7c152ff3ef31c3104b931538c5d6af6d9/bench/fixture.js).
