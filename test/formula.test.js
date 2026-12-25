import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import manifest from '../package.json' with { type: 'json' }

const script = join(import.meta.dirname, '../scripts/formula.mjs')
const { version } = manifest
const filename = `feather-cdp-${version}.tgz`

async function archive(t, metadata) {
  const dir = await mkdtemp(join(tmpdir(), 'feather-formula-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'package'))
  await writeFile(join(dir, 'package/package.json'), JSON.stringify(metadata))
  execFileSync('tar', ['-czf', filename, 'package'], { cwd: dir })
  return join(dir, filename)
}

test('formula targets the versioned release asset and hashes its exact contents', async t => {
  const file = await archive(t, manifest)
  const formula = execFileSync(process.execPath, [script, file], { encoding: 'utf8' })
  const digest = createHash('sha256').update(await readFile(file)).digest('hex')
  assert.ok(formula.includes(`url "https://github.com/yungibly/feather/releases/download/v${version}/${filename}"`))
  assert.ok(formula.includes(`sha256 "${digest}"`))
  assert.match(formula, /depends_on "node"$/m)
  assert.ok(formula.includes('bin.install_symlink cli => "feather"'))
  assert.ok(formula.includes('assert_equal "feather #{version}\\n", shell_output("#{bin}/feather --version")'))
  assert.ok(formula.includes('assert_match "feather batch", shell_output("#{bin}/feather guide")'))
})

test('formula rejects absent, misnamed or mismatched releases without printing Ruby', async t => {
  const wrong = await archive(t, { name: manifest.name, version: '0.0.0-invalid' })
  for (const args of [[], ['wrong.tgz'], [wrong]]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /Usage:|Expected feather-cdp@/)
  }
})
