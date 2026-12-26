import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium, TimeoutError } from '../index.js'

let browser
before(async () => { browser = await chromium.launch() })
after(async () => { await browser?.close() })

async function render(t, html) {
  const page = await browser.newPage()
  t.after(() => page.close())
  await page.setContent(html)
  return page
}

test('locators are strict and re-query the document on every call', async t => {
  const page = await render(t, '<ul><li data-id="11">A</li><li>B</li></ul>')
  const items = page.locator('li')
  assert.equal(await items.count(), 2)
  assert.deepEqual(await items.allTextContents(), ['A', 'B'])
  assert.equal(await page.textContent('li'), 'A')
  assert.equal(await page.getAttribute('li', 'data-id'), '11')
  await assert.rejects(items.textContent(), /matched 2 elements/)
  assert.equal(await items.last().getAttribute('data-id'), null)
  assert.equal(await items.nth(1).innerText(), 'B')
  assert.equal(await items.nth(2).count(), 0)
  await page.evaluate(() => { document.querySelector('ul').innerHTML = '<li>C</li>' })
  assert.equal(await items.first().textContent(), 'C')
  assert.deepEqual(await items.nth(1).allTextContents(), [])
  await assert.rejects(page.waitForSelector('['), /selector/i)
})

test('waits follow an element through its lifecycle and navigation', async t => {
  const page = await render(t, '<output hidden>abc</output>')
  const result = page.locator('output')
  await result.waitFor({ state: 'attached' })
  await result.waitFor({ state: 'hidden' })
  assert.equal(await result.isVisible(), false)
  await page.evaluate(() => { setTimeout(() => { document.querySelector('output').hidden = false }, 60) })
  await page.waitForSelector('output')
  assert.equal(await page.isVisible('output'), true)
  assert.equal(await page.waitForFunction(s => document.querySelector(s).textContent, 'output'), 'abc')
  assert.equal(await page.waitForFunction('document.readyState === "complete"'), true)
  await Promise.all([
    page.waitForSelector('#next'),
    result.waitFor({ state: 'detached' }),
    page.goto('about:blank').then(() => page.setContent('<b id="next">Next</b>')),
  ])
  assert.equal(await page.isVisible('output'), false)
})

test('waits have deadlines, surface predicate errors and stop when the page closes', async t => {
  const page = await render(t, '<input disabled>')
  // The reason must be available even if the first observer hasn't woken.
  await assert.rejects(page.click('input', { timeout: 150, polling: 500 }), /disabled/)
  await assert.rejects(page.waitForFunction(() => { throw new Error('predicate error') }), /predicate error/)
  await assert.rejects(page.waitForFunction(() => new Promise(() => {}), null, {
    timeout: 60, polling: 20,
  }), TimeoutError)
  const done = assert.rejects(page.waitForSelector('article', { timeout: 0 }), /closed/i)
  await page.close()
  await done
})

test('native mouse input waits for controls and checks hit targets', async t => {
  const page = await render(t, `
    <div style="height:2500px"></div>
    <button onmouseenter="window.hovered = true"
      onclick="window.clicked = event.isTrusted">Run</button>
    <div id="cover" style="position:fixed;inset:0"></div>
  `)
  await assert.rejects(page.click('button', { timeout: 250 }), /covered/)
  await page.evaluate(() => { setTimeout(() => document.querySelector('#cover').remove(), 60) })
  await page.locator('button').hover()
  assert.ok(await page.evaluate(() => window.hovered && scrollY > 0))
  await page.click('button')
  assert.equal(await page.evaluate(() => window.clicked), true)
})

test('fill, type and press dispatch browser input and keyboard events', async t => {
  const page = await render(t, `
    <form onsubmit="event.preventDefault(); window.submitted = true">
      <input readonly value="old" oninput="this.dataset.trusted = String(event.isTrusted)"
        onkeydown="this.dataset.key = event.key">
    </form>
    <div contenteditable>old</div>
  `)
  const field = page.locator('input')
  await page.evaluate(() => { setTimeout(() => { document.querySelector('input').readOnly = false }, 60) })
  await field.fill('New ☀')
  assert.equal(await field.getAttribute('data-trusted'), 'true')
  await page.type('input', ' hi!')
  assert.equal(await page.inputValue('input'), 'New ☀ hi!')
  assert.equal(await field.getAttribute('data-key'), '!')
  await field.press('Backspace')
  assert.equal(await field.inputValue(), 'New ☀ hi')
  await page.press('input', 'Enter')
  assert.equal(await page.evaluate(() => window.submitted), true)
  await page.fill('input', '')
  assert.equal(await field.inputValue(), '')
  await assert.rejects(field.type('late', { delay: 500, timeout: 60 }), TimeoutError)
  assert.equal(await field.inputValue(), '')
  await field.press('Shift+a')
  assert.equal(await field.inputValue(), 'A')
  await page.fill('[contenteditable]', 'Edited')
  assert.equal(await page.innerText('div'), 'Edited')
})

test('editing shortcuts move the caret and delete the selected characters', async t => {
  const page = await render(t, '<input>')
  const field = page.locator('input')
  await field.fill('abcd')
  await field.press('ArrowLeft')
  await field.press('Delete')
  assert.equal(await field.inputValue(), 'abc')
  await field.press('Shift+ArrowLeft')
  await field.press('Shift+ArrowLeft')
  await field.press('Backspace')
  assert.equal(await field.inputValue(), 'a')
  await field.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a')
  await field.press('x')
  assert.equal(await field.inputValue(), 'x')
})

test('check and uncheck are idempotent and verify the resulting state', async t => {
  const page = await render(t, `
    <input type="checkbox" onchange="window.changed = (window.changed || 0) + 1">
    <input type="radio">
    <input id="blocked" type="checkbox" onclick="event.preventDefault()">
  `)
  await page.check('input')
  await page.locator('input').first().check()
  assert.equal(await page.isChecked('input'), true)
  await page.uncheck('input')
  assert.equal(await page.isChecked('input'), false)
  assert.equal(await page.evaluate(() => window.changed), 2)
  await page.check('[type=radio]')
  await assert.rejects(page.uncheck('[type=radio]'), /radio button/)
  await assert.rejects(page.check('#blocked'), /did not change/)
})

test('delayed controls wake on mutation and bounded observers are released', async t => {
  const page = await render(t, '<button disabled onclick="window.hits++">Go</button>')
  await page.evaluate(() => {
    window.hits = 0
    window.active = 0
    window.mutations = 0
    window.MutationObserver = class extends MutationObserver {
      constructor(fn) {
        super(() => { window.mutations++; fn() })
      }
      observe(...args) {
        window.active++
        super.observe(...args)
        if (!window.mutations) queueMicrotask(() => { document.querySelector('button').disabled = false })
      }
      disconnect() {
        super.disconnect()
        window.active--
      }
    }
  })
  await page.click('button')
  assert.deepEqual(await page.evaluate('[hits, active, mutations]'), [1, 0, 1])
  assert.equal(await page.isVisible('.missing'), false)
  await assert.rejects(page.waitForSelector('.missing', { timeout: 80 }), TimeoutError)
  await page.waitForFunction('active === 0')
  assert.equal(await page.evaluate('hits'), 1)
})

test('unrelated mutations cannot cause unbounded retries', async t => {
  const page = await render(t, '<div>Busy</div>')
  await page.evaluate(() => {
    window.attempts = 0
    window.MutationObserver = class extends MutationObserver {
      observe(...args) {
        super.observe(...args)
        document.body.dataset.tick = String(++window.attempts)
      }
    }
  })
  await assert.rejects(page.waitForSelector('.missing', { timeout: 180 }), /no match/)
  const attempts = await page.evaluate('attempts')
  assert.ok(attempts > 0 && attempts < 25, `Observed ${attempts} retries`)
})

test('waits notice CSS changes without DOM mutations on a frozen page clock', async t => {
  const page = await render(t, '<style>div { visibility: hidden }</style><div>Ready</div>')
  await page.evaluate(() => {
    window.setTimeout = () => 0
    window.MutationObserver = class extends MutationObserver {
      observe(...args) {
        super.observe(...args)
        document.styleSheets[0].deleteRule(0)
      }
    }
  })
  await page.waitForSelector('div', { timeout: 1000 })
  assert.equal(await page.isVisible('div'), true)
})
