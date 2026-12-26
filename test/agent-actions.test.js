import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium, TimeoutError } from '../index.js'

let browser
before(async () => { browser = await chromium.launch({ fast: true }) })
after(async () => { await browser?.close() })

test('agent locators re-resolve, filter by role and handle quotes and regular expressions', async () => {
  await browser.withPage(async page => {
    await page.setContent(`<h2>Ready</h2><h3>Ready</h3>
      <label for="name">Full name</label><input id="name" placeholder="Your name">
      <button data-testid="save"><span>  Save   draft  </span></button>
      <button hidden>Save draft</button><button aria-label="Discard draft" disabled>×</button>
      <span id="hint">More</span><button aria-labelledby="hint">…</button>
      <script>window.log = []; document.onclick = e => log.push(e.target.closest('button').dataset.testid)</script>`)
    const save = page.getByRole('button', { name: /save draft/i })
    assert.equal(await page.getByRole('heading', { level: 3 }).count(), 1)
    assert.equal(await page.getByRole('button', { includeHidden: true, name: 'Save' }).count(), 2)
    assert.equal(await page.getByRole('button', { name: 'Discard' }).isDisabled(), true)
    assert.equal(await page.getByRole('button', { name: 'More' }).innerText(), '…')
    assert.equal(await page.locator('role=button[name="Save draft"]').count(), 1)
    assert.equal(await page.getByText('Save draft', { exact: true }).first().evaluate(e => e.tagName), 'SPAN')
    assert.equal(await page.getByText('missing")]; //').count(), 0)
    assert.equal(await page.getByTestId('sav').count(), 0)
    assert.equal(await page.locator('text=Save draft').count(), 2)
    await page.getByLabel('full NAME').fill('June')
    assert.equal(await page.getByPlaceholder(/name/i).inputValue(), 'June')
    await save.click()
    await page.evaluate(() => document.querySelector('button').outerHTML = '<button data-testid="new">Save draft</button>')
    await save.dblclick()
    assert.deepEqual(await page.evaluate('log'), ['save', 'new', 'new'])
    await page.getByLabel('Full name').clear()
    assert.equal(await page.inputValue('input'), '')
    assert.equal(await page.getByTestId('save').isHidden(), true)
    assert.equal(await page.getByRole('button', { name: 'Save' }).isVisible(), true)
    assert.ok((await save.boundingBox()).width > 10)
    assert.equal(await page.locator('button[hidden]').boundingBox(), null)
  })
})

test('evaluate callbacks receive the matched elements, JSON arguments and promises', async () => {
  await browser.withPage(async page => {
    await page.setContent('<p>one</p><p>two</p>')
    const items = page.locator('p')
    await assert.rejects(items.evaluate(e => e.textContent), /matched 2 elements/)
    const arg = JSON.parse('{"__proto__":"original"}')
    assert.deepEqual(await items.last().evaluate(async (el, a) => [el.innerText, a.__proto__], arg), ['two', 'original'])
    assert.deepEqual(await items.evaluateAll((els, x) => els.map(e => x + e.innerText), '!'), ['!one', '!two'])
    assert.deepEqual(await items.nth(2).evaluateAll(els => els), [])
    await page.evaluate(() => { setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<output>42</output>'), 50) })
    assert.equal(await page.locator('output').evaluate(e => +e.value), 42)
    await assert.rejects(page.getByText('never').evaluate(e => e, null, { timeout: 100 }), TimeoutError)
    await page.evaluate('window.runs=0')
    await assert.rejects(items.first().evaluate(() => { window.runs++; throw new Error('Execution context was destroyed') }), /destroyed/)
    assert.equal(await page.evaluate('runs'), 1)
  })
})

test('selectOption waits for options and dispatches input followed by change', async () => {
  await browser.withPage(async page => {
    await page.setContent(`<select multiple><option value="a">Alpha</option><option value="b">Bravo</option></select>
      <script>
      window.events = []
      for (const type of ['input', 'change']) document.addEventListener(type, e => events.push(e.type))
      </script>`)
    const box = page.getByRole('listbox')
    assert.deepEqual(await box.selectOption([{ index: 0 }, { label: 'Bravo' }]), ['a', 'b'])
    assert.deepEqual(await page.selectOption('select', 'b'), ['b'])
    await page.evaluate(() => { setTimeout(() => document.querySelector('select').add(new Option('Charlie', 'c')), 30) })
    assert.deepEqual(await box.selectOption('Charlie'), ['c'])
    assert.deepEqual(await box.selectOption([]), [])
    assert.deepEqual(await page.evaluate('events'), Array(4).fill(['input', 'change']).flat())
    await assert.rejects(box.selectOption({}), /Expected/)
    await assert.rejects(box.selectOption('never', { timeout: 80 }), TimeoutError)
  })
})

test('pipelined typing preserves trusted key order, focus and modifiers', async () => {
  await browser.withPage(async page => {
    await page.setContent(`<input><script>
      window.log = []
      for (const name of ['keydown','input','keyup']) document.addEventListener(name, e => log.push([name,e.isTrusted]))
    </script>`)
    const text = 'The quick brown fox jumps over 1234. '.repeat(3)
    const field = page.getByRole('textbox')
    await field.pressSequentially(text)
    assert.equal(await field.inputValue(), text)
    assert.deepEqual(await page.evaluate('log'), Array.from(text, () => [
      ['keydown', true], ['input', true], ['keyup', true],
    ]).flat())
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.down('Shift')
    await page.keyboard.press('x')
    await page.keyboard.up('Shift')
    await page.keyboard.insertText('✓')
    await page.keyboard.type('ok')
    await page.keyboard.press('Shift+1')
    assert.equal(await field.inputValue(), 'X✓ok!')
  })
})

test('mouse movements, buttons and wheel use real browser events', async () => {
  await browser.withPage(async page => {
    await page.setContent(`<button>Go</button><script>
      window.log = []
      for (const n of ['mousedown','mousemove','mouseup','wheel']) document.addEventListener(n,e=>log.push([n,e.buttons,e.isTrusted]))
    </script>`)
    await page.hover('button')
    await page.mouse.down()
    await page.mouse.move(24, 18, { steps: 3 })
    await page.mouse.up()
    await page.mouse.wheel(0, 100)
    await page.waitForFunction(() => log.some(([type]) => type === 'wheel'))
    const log = await page.evaluate('log')
    assert.ok(log.every(e => e[2]))
    assert.ok(log.some(([name, buttons]) => name === 'mousemove' && buttons === 1))
    assert.ok(log.some(([name, buttons]) => name === 'mouseup' && buttons === 0))
  })
})

test('locator screenshots use the chosen element at device scale', async () => {
  await browser.withPage(async page => {
    await page.setContent(`<button>A</button><button id="save" style="display:block;width:100px;height:40px">Save draft</button>`)
    const save = page.getByRole('button', { name: 'Save draft' })
    const bytes = await save.screenshot()
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [200, 80])
    assert.deepEqual(bytes, await page.screenshot({ selector: '#save' }))
    assert.deepEqual(bytes, await page.locator('button').last().screenshot())
    await assert.rejects(page.locator('button').screenshot(), /matched 2/)
    await assert.rejects(save.screenshot({ fullPage: true }), /only one/)
  }, { deviceScaleFactor: 2 })
})

test('selectors exclude script content and wrapped option text, invalid coordinates never click', async () => {
  await browser.withPage(async page => {
    await page.setContent(`<label>Country <select><option>Lebanon</option></select></label>
      <button onclick="window.hits++">Click</button>
      <script>window.hits = 0; const secret = 'script only'</script>`)
    assert.equal(await page.getByLabel('Country', { exact: true }).count(), 1)
    assert.equal(await page.getByText('script only').count(), 0)
    await page.hover('button')
    await assert.rejects(page.mouse.click(NaN, 0), /finite coordinates/)
    assert.equal(await page.evaluate('hits'), 0)
  })
})

test('inspect reads several fields without waiting for absent elements', async () => {
  await browser.withPage(async page => {
    await page.setContent('<p>First</p><p>Second</p><input type="checkbox" checked disabled hidden>')
    assert.deepEqual(await page.inspect(['p', 'input', 'missing']), [
      { count: 2, text: 'First', visible: true },
      { count: 1, text: '', value: 'on', checked: true, disabled: true, visible: false },
      { count: 0 },
    ])
    await assert.rejects(page.inspect([]), /selector/)
  })
})

test('role state filters distinguish missing state, true and false', async () => {
  await browser.withPage(async page => {
    await page.setContent(`<button>Plain</button><button aria-pressed="true">On</button>
      <button aria-pressed="false">Off</button><button aria-expanded="false">Menu</button>
      <select><option>Alpha</option><option selected>Bravo</option></select>`)
    assert.equal(await page.getByRole('button', { pressed: false }).innerText(), 'Off')
    assert.equal(await page.getByRole('button', { pressed: true }).innerText(), 'On')
    assert.equal(await page.getByRole('button', { expanded: false }).innerText(), 'Menu')
    assert.equal(await page.getByRole('option', { selected: true, includeHidden: true }).textContent(), 'Bravo')
    assert.throws(() => page.getByLabel(undefined), TypeError)
    assert.throws(() => page.getByRole(''), TypeError)
  })
})
