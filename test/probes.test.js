import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium, TimeoutError } from '../index.js'

test('small DOM probes keep selector data literal and resolve current matches', async t => {
  const browser = await chromium.launch({ fast: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(`
    <input value="first"><input value="second" disabled>
    <p title='He said "yes"'>First</p><p hidden>Second</p>
  `)
  const selector = `[title='He said "yes"']`
  const second = page.locator('xpath=//input').last()
  assert.deepEqual(await Promise.all([
    page.textContent(selector), page.getAttribute(selector, 'title'),
    page.getAttribute(selector, '"); window.touched = true; //'),
    second.inputValue(), second.isEnabled(), page.locator('p').last().boundingBox(),
    page.locator('css=p').allTextContents(), page.locator('//input').count(),
  ]), ['First', 'He said "yes"', null, 'second', false, null, ['First', 'Second'], 2])
  assert.equal(await page.evaluate('window.touched'), undefined)
  await assert.rejects(page.locator('xpath=//input').inputValue(), /matched 2 elements/)
  await assert.rejects(page.inputValue('p'), /Expected an input/)
  await page.evaluate(() => document.querySelector('input:disabled').remove())
  assert.equal(await second.inputValue(), 'first')
  await second.fill('new')
  assert.equal(await page.inputValue('input'), 'new')
})

test('predicate waits remain serial, honor explicit intervals and stop at the deadline', async t => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<script>window.calls = 0</script>')
  const result = await page.waitForFunction(async () => {
    if (window.busy) throw new Error('Overlapping predicate')
    window.busy = true
    await new Promise(resolve => setTimeout(resolve, 12))
    window.busy = false
    return ++window.calls === 4 && 'ready'
  })
  assert.equal(result, 'ready')
  await assert.rejects(page.waitForFunction(() => false, undefined, { polling: 0 }), /positive/)
  await assert.rejects(page.waitForFunction(() => {
    window.calls++
    return false
  }, undefined, { timeout: 100, polling: 500 }), TimeoutError)
  assert.equal(await page.evaluate('calls'), 5)
})
