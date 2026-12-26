// feather run examples/controls.mjs
import assert from 'node:assert/strict'

export default async page => {
  await page.setContent(`
    <label>City <input placeholder="Enter a city"></label>
    <select aria-label="Units">
      <option value="f">Fahrenheit</option>
      <option value="c">Celsius</option>
    </select>
    <button>Save</button><output></output>
    <script>
      document.querySelector('button').onclick = () => {
        const city = document.querySelector('input').value
        const units = document.querySelector('select').value
        document.querySelector('output').value = city + ' / ' + units
      }
    </script>`)
  await page.getByLabel('City').fill('Lisbon')
  await page.getByRole('combobox', { name: 'Units' }).selectOption('Celsius')
  await page.getByRole('button', { name: 'Save' }).click()
  const receipt = page.getByText('Lisbon / c', { exact: true })
  await receipt.waitFor()
  assert.equal(await receipt.innerText(), 'Lisbon / c')
  await receipt.screenshot({ path: 'receipt.png' })
  return { passed: true }
}
