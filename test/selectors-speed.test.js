import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from '../index.js'

let browser
before(async () => { browser = await chromium.launch({ fast: true }) })
after(async () => { await browser?.close() })

const ids = locator => locator.evaluateAll(els => els.map(el => el.id))

test('text matching preserves DOM order and only returns the innermost matching nodes', async () => {
  await browser.withPage(async page => {
    await page.setContent(`<article>Save draft <i id="first"> Save&nbsp;  draft </i></article>
      <p id="split">Save <script type="application/json">"secret"</script><b id="draft">draft</b></p>
      <p id="submit">Save <input value="draft" type="SUBMIT"></p>
      <div id="last" hidden>save\tDRAFT</div>
      <template>secret</template><style>/* secret */</style><noscript>secret</noscript>`)
    const names = ['first', 'split', 'submit', 'last']
    assert.deepEqual(await ids(page.getByText('save   DRAFT')), names)
    assert.deepEqual(await ids(page.getByText(/^save draft$/gi)), names)
    assert.deepEqual(await ids(page.locator('text="Save draft"')), names.slice(0, 3))
    assert.equal(await page.getByText('secret').count(), 0)
    await page.evaluate(() => { document.querySelector('input').value = 'now' })
    assert.deepEqual(await ids(page.getByText('Save now', { exact: true })), ['submit'])
    assert.deepEqual(await ids(page.getByText('draft', { exact: true })), ['draft'])
  })
})

test('text normalizes before case folding and reads through shadowed DOM properties', async () => {
  await browser.withPage(async page => {
    await page.setContent(`<p id="greek">ΟΣ\uFEFFΑ</p>
      <demo-card id="card">Visible</demo-card>
      <section id="order">Order <form>Save <input name="firstChild">
        <input name="parentElement"><input type="submit" value="now"></form></section>
      <script>customElements.define('demo-card', class extends HTMLElement {
        get textContent() { return 'unrelated' }
      })</script>`)
    assert.deepEqual(await ids(page.getByText('ΟΣ')), ['greek'])
    assert.deepEqual(await ids(page.getByText('Visible')), ['card'])
    assert.equal(await page.getByText('unrelated').count(), 0)
    assert.deepEqual(await ids(page.getByText('Order Save now', { exact: true })), ['order'])
  })
})

test('role lookup honors explicit overrides, input types, hidden ancestors and replacement', async () => {
  await browser.withPage(async page => {
    await page.setContent(`<button role="link" id="override">Read</button><a href="/" id="link">More</a>
      <a>No href</a><span role="button link" id="custom">Send</span>
      <details><summary id="summary">Send</summary></details>
      <input type="submit" value="Send" id="submit">
      <div aria-hidden="true"><button id="hidden">Send</button></div>
      <input type="search" id="search"><input type="email" id="email"><textarea id="notes"></textarea>
      <select id="one"><option>East</option></select><select multiple id="many"><option>West</option></select>
      <h6 id="h6">Title</h6><div role="heading" aria-level="6" id="custom-heading">Title</div>`)
    const send = page.getByRole('button', { name: 'Send', exact: true })
    assert.deepEqual(await ids(send), ['custom', 'summary', 'submit'])
    assert.deepEqual(await ids(page.getByRole('button', { includeHidden: true })), ['custom', 'summary', 'submit', 'hidden'])
    assert.deepEqual(await ids(page.getByRole('link')), ['override', 'link'])
    assert.deepEqual(await ids(page.getByRole('textbox')), ['email', 'notes'])
    assert.deepEqual(await ids(page.getByRole('searchbox')), ['search'])
    assert.deepEqual(await ids(page.getByRole('combobox')), ['one'])
    assert.deepEqual(await ids(page.getByRole('listbox')), ['many'])
    assert.deepEqual(await ids(page.getByRole('heading', { level: 6 })), ['h6', 'custom-heading'])
    assert.equal(await page.getByRole('button], input, [role=button').count(), 0)
    await page.evaluate(() => { document.querySelector('#custom').outerHTML = '<button id="new">Send</button>' })
    assert.deepEqual(await ids(send), ['new', 'summary', 'submit'])
  })
})

test('labels ignore embedded controls and attribute searches treat names as data', async () => {
  await browser.withPage(async page => {
    await page.setContent(`<label>Pick <b>region</b> <select id="region"><option>West</option></select></label>
      <label>Post <input type="submit" id="post" value="Reply"></label>
      <input placeholder="Real  name" id="name"><div data-testid="Lee's account" id="item"></div>`)
    assert.deepEqual(await ids(page.getByLabel('Pick region', { exact: true })), ['region'])
    assert.deepEqual(await ids(page.getByLabel('Post', { exact: true })), ['post'])
    assert.deepEqual(await ids(page.getByPlaceholder('REAL name')), ['name'])
    assert.deepEqual(await ids(page.getByTestId("Lee's account")), ['item'])
    assert.equal(await page.getByTestId('");throw new Error(1)//').count(), 0)
    assert.deepEqual(await ids(page.locator('css=input[placeholder]')), ['name'])
    assert.deepEqual(await ids(page.locator('xpath=//input[@placeholder]')), ['name'])
  })
})
