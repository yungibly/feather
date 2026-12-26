import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import manifest from '../package.json' with { type: 'json' }

const { version } = manifest
const filename = `feather-cdp-${version}.tgz`
const archive = process.argv[2]
if (!/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version))
  throw new Error('Expected a stable release version in package.json')
if (process.argv.length !== 3 || basename(archive) !== filename)
  throw new Error(`Usage: node scripts/formula.mjs dist/${filename}`)

// Read the packed manifest without unpacking files or executing package code.
const packed = JSON.parse(execFileSync('tar', ['-xOzf', resolve(archive), 'package/package.json']))
if (packed.name !== 'feather-cdp' || packed.version !== version)
  throw new Error(`Expected feather-cdp@${version} inside ${filename}`)
const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex')

console.log(`class Feather < Formula
  desc "Drive headless Chromium for screenshots, scripts and tests"
  homepage "https://github.com/yungibly/feather"
  url "https://github.com/yungibly/feather/releases/download/v${version}/${filename}"
  version "${version}"
  sha256 "${sha256}"

  depends_on "node"

  def install
    libexec.install Dir["*"]
    cli = libexec/"bin/feather.js"
    inreplace cli, "#!/usr/bin/env node", "#!#{Formula["node"].opt_bin}/node"
    cli.chmod 0755
    bin.install_symlink cli => "feather"
  end

  def caveats
    <<~EOS
      Local captures use installed Chrome or Chromium by default.
      Add --shell to use Chrome Headless Shell, including Playwright's cached copy.
      If discovery fails, set FEATHER_CHROMIUM or FEATHER_CHROMIUM_SHELL to the executable.
      Run feather guide for usage examples.
    EOS
  end

  test do
    assert_equal "feather #{version}\\n", shell_output("#{bin}/feather --version")
    assert_match "feather batch", shell_output("#{bin}/feather guide")
  end
end`)
