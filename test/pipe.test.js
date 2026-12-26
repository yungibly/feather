import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from '../index.js'
import { decode, encode, frames } from '../lib/pipe.js'

const hex = str => Buffer.from(str.replaceAll(' ', ''), 'hex')
const small = hex('d8185a 00000006 bf 626964 01 ff')
const legacy = hex('d85a 00000006 bf 626964 01 ff')
const data = hex('d8185a 00000010 bf 626964 01 6464617461 d643 0001ff ff')

test('Chromium envelopes, optional binary values and JSON-compatible params', () => {
  assert.deepEqual(encode({ id: 1 }), small)
  assert.deepEqual(decode(legacy), { id: 1 })
  assert.deepEqual(decode(data), { id: 1, data: 'AAH/' })
  assert.deepEqual(decode(data, id => id === 1), { id: 1, data: hex('0001ff') })
  const message = {
    values: [null, true, false, undefined, , NaN, Infinity, -2147483648, -256, -25, -24, 23, 24, 255,
      256, 65535, 65536, 2147483647, 2 ** 44, -123.5, { toJSON: key => key }, new Date(0)],
    strings: ['\u0000', '\ud800', '\udfff', '⭐', '𝄞'.repeat(33000)],
    omitted: undefined, special: { ['__proto__']: { id: 2 }, constructor: 'value' },
  }
  const result = decode(encode(message))
  assert.deepEqual(result, JSON.parse(JSON.stringify(message)))
  assert.equal(Object.getPrototypeOf(result.special), Object.prototype)
  assert.throws(() => encode({ n: 1n }), TypeError)
  message.loop = message
  assert.throws(() => encode(message), /Circular/)
})

test('binary pipe handles arbitrary splits, coalescing, and malformed replies', () => {
  const sequence = [small, data, legacy, small, legacy]
  const stream = Buffer.concat(sequence)
  for (let n = 1; n <= stream.length; n++) {
    const framesSeen = []
    const push = frames(frame => framesSeen.push(frame))
    for (let i = 0; i < stream.length; i += n) push(stream.subarray(i, i + n))
    assert.deepEqual(framesSeen, sequence)
  }
  for (let n = 0; n < data.length; n++) assert.throws(() => decode(data.subarray(0, n)))
  for (const bad of ['d8185a 80000000', 'd8185a 00000000', '7b226964223a31'])
    assert.throws(() => frames(assert.fail)(hex(bad)), /Invalid/)
  for (const bad of ['d8185a 00000002 bfff00', 'd8185a 00000004 bf0101ff', 'd8185a 00000003 bf61ff',
    'd8185a 00000005 bf6141f7ff', 'd8185a 00000002 bf00', 'd8185a 00000005 bf6141fbff'])
    assert.throws(() => decode(hex(bad)))
})

test('binary pipe preserves raw CDP, errors, events, JS values and image bytes across sessions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'feather-pipe-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const browser = await chromium.launch({ headlessShell: process.env.FEATHER_TEST_SHELL === '1', binaryPipe: true })
  t.after(() => browser.close())
  const [a, b] = await Promise.all([browser.newPage(), browser.newPage()])
  await Promise.all([a.setContent('<input><button>Save</button>'), b.setContent('<p>Other</p>')])
  const log = once(a, 'console')
  await a.evaluate(() => console.log('⚡'))
  assert.equal((await log)[0].text(), '⚡')
  await a.fill('input', '世界')
  assert.equal(await a.inputValue('input'), '世界')
  const value = { long: '𝄞'.repeat(76000), nested: [1, null, 2.5, true, 'x\0y', '\ud800'] }
  assert.deepEqual(await a.evaluate(x => x, value), value)
  await assert.rejects(a.send('Unknown.noSuchMethod'), /Unknown.noSuchMethod/)
  const path = join(dir, 'image.png')
  const [image, raw] = await Promise.all([a.screenshot({ path }), b.send('Page.captureScreenshot')])
  assert(Buffer.isBuffer(image))
  assert.deepEqual(await readFile(path), image)
  assert.equal(typeof raw.data, 'string')
  assert.deepEqual((await a.send('Page.captureScreenshot')).data, image.toString('base64'))
  assert.deepEqual(await b.screenshot(), Buffer.from(raw.data, 'base64'))
  assert.equal((await b.pdf()).toString('ascii', 0, 5), '%PDF-')
})
