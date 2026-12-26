export function validSelectors(selectors) {
  if (!Array.isArray(selectors) || !selectors.length) return false
  for (const css of selectors) if (typeof css !== 'string' || !css.trim()) return false
  return true
}

// Immediate CSS reads in a single renderer task. Missing selectors have
// count zero. All selectors cross the protocol as data.
export function inspect(selectors) {
  return selectors.map(css => {
    const matches = document.querySelectorAll(css)
    const el = matches[0]
    if (!el) return { count: 0 }
    const { width, height } = el.getBoundingClientRect()
    const result = { count: matches.length, text: el.textContent,
      visible: width > 0 && height > 0 && getComputedStyle(el).visibility === 'visible' }
    if (el.matches('input, textarea, select')) result.value = el.value
    if (el.matches('input[type=checkbox], input[type=radio]')) result.checked = el.checked
    if ('disabled' in el) result.disabled = el.matches(':disabled')
    return result
  })
}
