import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

test('finds the newest desktop Chromium in a Playwright cache without loading Playwright',
  { skip: process.platform !== 'linux' }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'feather-cache-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    for (const build of [999, 1000]) {
      const folder = join(dir, 'chromium-' + build, 'chrome-linux64')
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'chrome'), '')
    }
    const lookup = overrides => execFileSync(process.execPath, [
      '-e', "process.stdout.write(require('feather-cdp').chromium.executablePath())",
    ], { cwd: join(import.meta.dirname, '..'), env: { PATH: '', PLAYWRIGHT_BROWSERS_PATH: dir, ...overrides },
      encoding: 'utf8' })
    assert.equal(lookup(), join(dir, 'chromium-1000/chrome-linux64/chrome'))
    assert.equal(lookup({ FEATHER_CHROMIUM: '/explicit' }), '/explicit')
    const shell = join(dir, 'chromium_headless_shell-1234/chrome-headless-shell-linux64')
    await mkdir(shell, { recursive: true })
    await writeFile(join(shell, 'chrome-headless-shell'), '')
    assert.equal(execFileSync(process.execPath, [
      '-e', "process.stdout.write(require('feather-cdp').chromium.executablePath({ headlessShell: true }))",
    ], { cwd: join(import.meta.dirname, '..'), env: { PATH: '', PLAYWRIGHT_BROWSERS_PATH: dir },
      encoding: 'utf8' }), join(shell, 'chrome-headless-shell'))
  })
