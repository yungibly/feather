import { chromium, type Locator, type Page } from 'feather-cdp'

async function controls(page: Page) {
  await page.getByLabel(/city/i).fill('Lisbon')
  const select = page.getByRole('combobox', { name: 'Units', exact: true })
  const values: string[] = await select.selectOption({ label: 'Celsius' })
  await page.getByRole('option', { selected: true, includeHidden: true }).count()
  await page.getByRole('button', { pressed: false }).count()
  await page.getByRole('button', { expanded: true }).count()
  const save: Locator = page.getByText('Save')
  const result: string = await save.evaluate((element, suffix) => element.innerText + suffix, '!')
  const labels: (string | null)[] = await page.locator('label').evaluateAll(nodes => nodes.map(n => n.textContent))
  const box = await save.boundingBox()
  if (box) await page.mouse.click(box.x + 1, box.y + 1)
  await page.keyboard.press('ControlOrMeta+a')
  await save.screenshot({ path: 'save.png' })
  await page.screenshot({ selector: save })
  return { result, labels, values }
}

const browser = await chromium.launch({ fast: true, binaryPipe: true })
try {
  await browser.withPage(controls, { prefetch: true, colorScheme: 'dark' })
} finally {
  await browser.close()
}
