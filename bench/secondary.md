# Delayed controls, large images and screenshot sweeps

Feather 0.3.0 ran in fast mode on Linux with Node 24.22.3 and Chrome Headless Shell 151.0.7922.34. Each comparison used the same browser executable and cgroup limits of four CPUs and 16 GiB. The direct Playwright comparisons used version 1.62.1 with its default rendering flags. Fast mode changes frame pacing and compositing. These local workloads measure different operations and should be read separately.

## Waiting for a button

[The interaction test](interaction.js) resets an 800 × 450 page, fills a field or clicks a button, then clicks a second button that appears or becomes enabled after a requested 4–15 ms delay. Each job verifies trusted events, submission order and the unique result. Timing includes the page reset and checks, with no screenshots. Each driver reuses a page for four warmups and 24 measured jobs per round. Driver order alternates across three rounds.

| Trigger | Playwright jobs/s | Feather jobs/s | Throughput ratio | Playwright ready-to-click p50 / p95 | Feather ready-to-click p50 / p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Fill input](results/input.json) | 13.880 | 57.290 | 4.128× | 32.95 / 52.80 ms | 2.10 / 3.77 ms |
| [Click](results/click.json) | 10.284 | 55.946 | 5.440× | 28.15 / 56.005 ms | 1.90 / 3.31 ms |

Rates and percentiles are medians across rounds. Ratios divide the median rates. Ready-to-click measures the time from the button becoming available to its click handler firing. On the click test the median timer delay was 13.4 ms for Playwright and 9.65 ms for Feather.

## Large captures

[The capture test](large.js) changes a colored square on a seeded, high-entropy 1920 × 1080 canvas at device scale 1. [Five timed captures](results/large.json) followed one warmup on each page. Median time includes the screenshot and file write. Peak RSS covers one fresh Node worker per driver and format, including startup and warmup. Chromium and the separate verifier are excluded.

| Format | Playwright time | Feather time | Playwright peak RSS | Feather peak RSS |
| --- | ---: | ---: | ---: | ---: |
| PNG | 467.80 ms | 306.97 ms | 213.49 MiB | 101.95 MiB |
| JPEG, quality 90 | 142.23 ms | 150.17 ms | 161.54 MiB | 58.57 MiB |

Feather took 34.4% less time for PNG and **5.6% more time for JPEG**. All five PNG pairs had identical decoded pixels with different compression. All five JPEG pairs matched byte for byte. The verifier checks dimensions, file hashes against returned bytes and changes between consecutive images.

## Four screenshots per command

[The CLI test](fastshot.js) serves the local [weather page](../examples/weather.html) with added dark styles. It captures light and dark at 1440 × 900 and 820 × 1180, both at device scale 1. Each figure is the median of three commands from launch through exit. Verification runs afterward.

| Command | Document loads | [Initial run](results/fastshot.json) | [Final run](results/fastshot-final.json) |
| --- | ---: | ---: | ---: |
| Feather `sweep --shell --fast`, fresh browser | 1 | 419 ms | 420 ms |
| Fastshot matrix, warm daemon | 4 | 875 ms | 684 ms |
| Fastshot `--do`, warm daemon | 1 | 1,077 ms | 1,037 ms |
| Fastshot matrix, daemon off | 4 | 1,312 ms | 1,202 ms |
| Fastshot `--do`, daemon off | 1 | 1,731 ms | 1,629 ms |

Fastshot 0.4.0 used Playwright Core 1.66.1. Its first command supplied the reference images and started the daemon. This took 1,309 ms in the final run and is excluded from the medians. All six measured warm calls found a browser ready. Every full-size PNG matched its reference pixel for pixel. Fastshot also generates a report and contact sheet. The timings include that extra work. Feather writes the four PNGs and reuses one live document, so state can carry across variants.

## Reproduce on Linux

Run from the Feather checkout under the same resource limits. The optional benchmark dependencies and pinned Fastshot checkout are separate from Feather's runtime.

```sh
npm install --no-save --package-lock=false playwright@1.62.1 pngjs@7.0.0
export PLAYWRIGHT_BROWSERS_PATH="$(mktemp -d)"
npx --no-install playwright install chromium-headless-shell
node bench/interaction.js --trigger input --rounds 3
node bench/interaction.js --trigger click --rounds 3
node bench/large.js --shell --rounds 5

shot="$(mktemp -d)"
git clone https://github.com/yungibly/fastshot.git "$shot"
git -C "$shot" checkout b96c5f69a08fd645b266bb727d221f329247e523
npm --prefix "$shot" ci
node bench/fastshot.js --fastshot "$shot" --rounds 3
```

The Fastshot harness uses a private daemon directory and stops the daemon on exit. Check the executable and version in the JSON output. Set `FEATHER_CHROMIUM_SHELL` to an absolute path if another installed shell takes precedence.
