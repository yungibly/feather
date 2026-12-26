import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from '../index.js'
import { Keyboard, Mouse } from '../lib/input.js'

// Hold all protocol replies. Only an undelayed gesture in fast mode can
// dispatch its entire sequence before the first acknowledgement.
function transport(fast) {
  const gate = Promise.withResolvers(), sent = []
  const page = {
    context: () => ({ browser: () => ({ _fast: fast }) }),
    signal: new AbortController().signal,
    send(method, args) { sent.push(args); return gate.promise },
  }
  page.keyboard = new Keyboard(page)
  page.mouse = new Mouse(page)
  return { ...page, sent, release: gate.resolve }
}

test('fast gestures queue native events with the correct modifier and button masks', async () => {
  const { keyboard, mouse, sent, release } = transport(true)
  const press = keyboard.press('Control+Shift+a')
  assert.deepEqual(sent.map(e => [e.type, e.key, e.modifiers]), [
    ['rawKeyDown', 'Control', 2], ['rawKeyDown', 'Shift', 10],
    ['rawKeyDown', 'A', 10], ['keyUp', 'A', 10], ['keyUp', 'Shift', 2], ['keyUp', 'Control', 0],
  ])
  sent.length = 0
  const click = mouse.dblclick(12, 34)
  assert.deepEqual(sent.map(e => [e.type, e.buttons, e.clickCount]), [
    ['mouseMoved', 0, undefined], ['mousePressed', 1, 1], ['mouseReleased', 0, 1],
    ['mousePressed', 1, 2], ['mouseReleased', 0, 2],
  ])
  release()
  await Promise.all([press, click])
})

test('ordinary mode, delays and multi-step moves still wait for acknowledgements', async () => {
  for (const [fast, action] of [
    [false, page => page.keyboard.press('Control+a')],
    [true, page => page.keyboard.press('Shift+x', { delay: 1 })],
    [false, page => page.mouse.dblclick(20, 20)],
    [true, page => page.mouse.dblclick(20, 20, { delay: 1 })],
    [true, page => page.mouse.dblclick(20, 20, { steps: 2 })],
  ]) {
    const page = transport(fast)
    const operation = action(page)
    assert.equal(page.sent.length, 1)
    page.release()
    await operation
  }
})

test('shortcuts preserve held modifiers, native key order and trusted double clicks', async t => {
  const browser = await chromium.launch({ fast: true })
  t.after(() => browser.close())
  await browser.withPage(async page => {
    await page.setContent(`<input><button>Save</button><script>
      window.keys = []; window.clicks = []
      for (const type of ['keydown', 'keyup']) document.addEventListener(type,
        e => keys.push([type, e.key, e.shiftKey, e.isTrusted]))
      for (const type of ['mousedown', 'mouseup', 'click', 'dblclick']) document.addEventListener(type,
        e => clicks.push([type, e.detail, e.isTrusted]))
    </script>`)
    await page.focus('input')
    await page.keyboard.down('Shift')
    await page.keyboard.press('Shift+a')
    await page.keyboard.press('b')
    await page.keyboard.up('Shift')
    await page.press('input', 'Shift+c')
    await page.keyboard.press('d')
    assert.equal(await page.inputValue('input'), 'ABCd')
    const pair = (key, shift) => [['keydown', key, shift, true], ['keyup', key, shift, true]]
    assert.deepEqual(await page.evaluate('keys'), [
      ['keydown', 'Shift', true, true], ...pair('A', true), ...pair('B', true), ['keyup', 'Shift', false, true],
      ['keydown', 'Shift', true, true], ...pair('C', true), ['keyup', 'Shift', false, true], ...pair('d', false),
    ])
    await page.dblclick('button')
    const click = n => [['mousedown', n, true], ['mouseup', n, true], ['click', n, true]]
    assert.deepEqual(await page.evaluate('clicks'), [...click(1), ...click(2), ['dblclick', 2, true]])
  })
})
