# Reading twelve fields on a warm page

[inspect.js](inspect.js) measures one common agent task. A command reads twelve paragraphs using CSS selectors and returns the match count, first match’s text, and visibility for each. Two paragraphs are hidden. Each request rotates the selector order and the coordinator checks every result against the fixture.

The [recorded trials](results/v0.4-inspect.json) ran on Linux under four CPUs of quota and 16 GiB of memory with Node 24.22.3, Playwright 1.62.1 and Chrome Headless Shell 151.0.7922.34. Each median covers five trials of 120 verified commands.

| Mode | Work per command | Median ms |
| --- | --- | ---: |
| `inspect` | One Feather 0.4.0 session command with one `inspect` action | 1.006 |
| `baselineSeparate` | One Feather 0.3.0 session command with twelve sequential `evaluate` actions | 5.217 |
| `baselineGrouped` | One Feather 0.3.0 session command with a single evaluation reading all fields | 0.858 |
| `playwrightSeparate` | Twelve sequential Playwright `page.evaluate` calls | 10.470 |
| `playwrightGrouped` | One Playwright `page.evaluate` call reading all fields | 1.480 |

Grouping accounts for most of the difference. The built-in inspection returned the same values in 81% less time than separate 0.3.0 evaluations and 90% less time than separate Playwright evaluations. Against hand-written grouped expressions, it took 32% less time than Playwright and 17% more time than Feather 0.3.0. A custom grouped expression remains available in Feather 0.4.0. The built-in action also checks for form state, which the paragraph-specific script omits.

The grouped baselines show the cost of a script already optimized for one renderer round trip. Both baselines use the same page expressions. The CLI timings include JSON serialization, local pipe transport and reply parsing. Playwright runs directly in the coordinator. Only one command is outstanding at a time.

Each mode launches the same sandboxed Chrome Headless Shell binary. Both CLIs use `--fast` and Playwright gets the same three rendering flags. Each trial reuses one 1280 × 720 page. Launch, fixture setup, twelve warmup commands and shutdown are outside timing. A trial reports elapsed milliseconds per verified command. The default five rounds rotate the mode order so every mode starts once. The measurements describe local DOM reads. They exclude navigation, user input, screenshot capture and context setup.

## Reproduce

Run from the repository root with the v0.3.0 tag available. The benchmark uses Playwright only for comparison.

```sh
npm install --no-save --package-lock=false playwright@1.62.1
npx --no-install playwright install chromium-headless-shell
baseline="$(mktemp -d)"
git archive v0.3.0 | tar -x -C "$baseline"
node bench/inspect.js --baseline "$baseline/bin/feather.js" --check
node bench/inspect.js --baseline "$baseline/bin/feather.js" > inspect.json
```

Use `--executable PATH` to pick an installed Chromium for all modes. Defaults are `--rounds 5 --jobs 120`. The JSON includes versions, Linux cgroup v2 limits when available, every trial and the medians.
