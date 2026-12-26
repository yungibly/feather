// A second workload for scripts that perform several interactions per page.
// Both drivers run the same locator API calls. A receipt requires every step.
import assert from 'node:assert/strict'

export const html = `<!doctype html><meta charset="utf-8"><title>Bookshop</title>
<style>
  body { background: #eef1f8; font: 18px sans-serif; margin: 40px }
  main { padding: 20px; border-radius: 12px; background: white }
  input, button { font: inherit; padding: 6px }
  output { position: absolute; inset: 300px 40px 40px; padding: 20px; color: white }
</style>
<main>
  <section>
    <h1>Field notes</h1>
    <button>Add to bag</button>
  </section>
  <section hidden>
    <h1>Shopping bag</h1>
    <button>Increase quantity</button> <strong data-testid="total">$12</strong>
    <button>Checkout</button>
  </section>
  <section hidden>
    <h1>Delivery</h1>
    <label>Recipient <input></label>
    <label><input type="checkbox"> Gift wrap</label>
    <button>Review</button>
  </section>
  <section hidden>
    <h1>Confirm order</h1>
    <p></p>
    <button>Place order</button>
  </section>
  <output></output>
</main>
<script>
  (() => {
    const sections = document.querySelectorAll('section')
    const [add, more, checkout, review, submit] = document.querySelectorAll('button')
    const [name, gift] = document.querySelectorAll('input')
    const receipt = document.querySelector('output')
    let quantity = 0, typed, wrapped
    const show = n => sections.forEach((section, i) => section.hidden = i !== n)
    add.onclick = e => { if (e.isTrusted) { quantity++; show(1) } }
    more.onclick = e => {
      if (e.isTrusted) document.querySelector('strong').textContent = '$' + 12 * ++quantity
    }
    checkout.onclick = e => { if (e.isTrusted) show(2) }
    name.oninput = e => { if (e.isTrusted) typed = name.value }
    gift.onclick = e => { if (e.isTrusted) wrapped = gift.checked }
    review.onclick = e => {
      if (!e.isTrusted || !wrapped || !typed || quantity !== 2) return
      document.querySelector('p').textContent = typed + ' · 2 books · gift wrapped · $24'
      show(3)
    }
    submit.onclick = e => {
      if (!e.isTrusted) return
      show(-1)
      receipt.textContent = 'Saved ' + typed
      receipt.style.background = 'rgb(5, 97, 76)'
    }
  })()
</script>`

export async function checkout(page, customer) {
  const button = name => page.getByRole('button', { name, exact: true })
  await button('Add to bag').click()
  await button('Increase quantity').click()
  assert.equal(await page.getByTestId('total').textContent(), '$24')
  await button('Checkout').click()
  await page.getByLabel('Recipient').fill(customer)
  await page.getByLabel('Gift wrap').check()
  await button('Review').click()
  assert.equal(await page.locator('p').innerText(), customer + ' · 2 books · gift wrapped · $24')
  await button('Place order').click()
  return page.locator('output').textContent()
}
