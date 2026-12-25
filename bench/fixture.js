import assert from 'node:assert/strict'
import { readFileSync, unlinkSync } from 'node:fs'

const viewport = { width: 800, height: 450 }
const html = `<!doctype html><meta charset="utf-8"><title>Tasks</title>
<style>
  body { background: #eef1f8; font: 18px sans-serif; margin: 40px }
  form { padding: 28px; border-radius: 12px; background: white }
  input, button { font: inherit; padding: 8px }
  output { position: absolute; inset: 300px 40px 40px; padding: 20px; color: white }
</style>
<form>
  <h1>Task list</h1>
  <label>New task <input id="task"></label>
  <button>Save</button>
  <output>Waiting</output>
</form>
<script>
  document.querySelector('form').onsubmit = event => {
    event.preventDefault()
    const result = document.querySelector('output')
    result.textContent = 'Saved ' + document.querySelector('input').value
    if (event.isTrusted) result.style.background = 'rgb(5, 97, 76)'
  }
</script>`
export function fixture(id, path) {
  return { id, html, viewport, actions: [
    { fill: '#task', value: 'Job ' + id },
    { click: 'button' },
    { evaluate: 'document.querySelector("output").textContent' },
    { screenshot: { path } },
  ] }
}

export function check({ id, ok, error, results }, expectedId, path) {
  assert(ok, error)
  assert.equal(id, expectedId)
  assert.equal(results[2], 'Saved Job ' + expectedId)
  const png = readFileSync(path)
  unlinkSync(path)
  assert.equal(png.length, results[3].bytes)
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(png.readUInt32BE(16), viewport.width)
  assert.equal(png.readUInt32BE(20), viewport.height)
  assert.equal(png.subarray(-8).toString('hex'), '49454e44ae426082')
  return png
}
