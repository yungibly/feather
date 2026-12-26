import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'

const linux = { skip: process.platform !== 'linux' }

async function cache(t) {
  const dir = await mkdtemp(join(tmpdir(), 'feather-cache-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  async function add(relative) {
    const path = join(dir, relative)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '')
    return path
  }
  function lookup({ arch = 'x64', shell = false, env } = {}) {
    return execFileSync(process.execPath, ['-e', `
      Object.defineProperty(process, 'arch', { value: process.argv[1] })
      const { chromium } = require('feather-cdp')
      process.stdout.write(chromium.executablePath({ headlessShell: process.argv[2] === 'true' }))
    `, arch, String(shell)], {
      cwd: join(import.meta.dirname, '..'), encoding: 'utf8', stdio: 'pipe',
      env: { PATH: '', PLAYWRIGHT_BROWSERS_PATH: dir, ...env },
    })
  }
  return { add, lookup }
}

test('prefers explicit paths, then the newest cached build of the requested browser', linux, async t => {
  const { add, lookup } = await cache(t)
  await add('chromium-999/chrome-linux64/chrome')
  const newest = await add('chromium-1000/chrome-linux64/chrome')
  const shell = await add('chromium_headless_shell-1234/chrome-headless-shell-linux64/chrome-headless-shell')
  assert.equal(lookup(), newest)
  assert.equal(lookup({ env: { FEATHER_CHROMIUM: '/explicit' } }), '/explicit')
  assert.equal(lookup({ shell: true }), shell)
  assert.equal(lookup({ shell: true, env: { FEATHER_CHROMIUM_SHELL: '/shell' } }), '/shell')
})

test('suggests --shell when only Headless Shell is installed and keeps desktop as default', linux, async t => {
  const { add, lookup } = await cache(t)
  await add('chromium_headless_shell-1234/chrome-headless-shell-linux64/chrome-headless-shell')
  assert.throws(() => lookup(), /Chromium not found.*--shell/)
})

test('Linux ARM64 recognizes both legacy and architecture-specific Playwright downloads', linux, async t => {
  const { add, lookup } = await cache(t)
  const arch = 'arm64'
  const desktop = await add('chromium-1000/chrome-linux/chrome')
  const shell = await add('chromium_headless_shell-1000/chrome-linux/headless_shell')
  assert.equal(lookup({ arch }), desktop)
  assert.equal(lookup({ arch, shell: true }), shell)
  const newDesktop = await add('chromium-1234/chrome-linux-arm64/chrome')
  const newShell = await add('chromium_headless_shell-1234/chrome-headless-shell-linux-arm64/chrome-headless-shell')
  assert.equal(lookup({ arch }), newDesktop)
  assert.equal(lookup({ arch, shell: true }), newShell)
  assert.equal(lookup(), desktop)
  assert.equal(lookup({ shell: true }), shell)
})
