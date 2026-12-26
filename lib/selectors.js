const implicit = { BUTTON: 'button', IMG: 'img', TEXTAREA: 'textbox', NAV: 'navigation', MAIN: 'main',
  UL: 'list', OL: 'list', LI: 'listitem', TR: 'row', TD: 'cell', TABLE: 'table', DIALOG: 'dialog',
  OPTION: 'option', PROGRESS: 'progressbar', SUMMARY: 'button', ASIDE: 'complementary', ARTICLE: 'article' }
const inputs = { text: 'textbox', email: 'textbox', tel: 'textbox', url: 'textbox',
  checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox',
  button: 'button', submit: 'button', reset: 'button', image: 'button' }

// Restrict the DOM scan to relevant tags. Only static tag names reach CSS.
// An explicit role on any element can override its implicit role.
function candidates(role) {
  const tags = Object.keys(implicit).filter(tag => implicit[tag] === role)
  const types = Object.keys(inputs).filter(type => inputs[type] === role)
  const selectors = ['[role]', ...tags]
  if (types.length) selectors.push('input')
  if (role === 'link') selectors.push('a[href]')
  if (role === 'listbox' || role === 'combobox') selectors.push('select')
  if (role === 'heading') selectors.push('h1,h2,h3,h4,h5,h6')
  return [selectors.join(',').toLowerCase(), tags, types]
}

// The following helpers are serialized into the page on demand.
function xpath(path) {
  const result = document.evaluate(path, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE)
  return Array.from({ length: result.snapshotLength }, (_, i) => result.snapshotItem(i))
}

function matcher({ name, exact, regex }) {
  const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim()
  const re = regex && new RegExp(...regex)
  const wanted = exact ? clean(name) : clean(name).toLowerCase()
  const first = exact && wanted.split(' ', 1)[0]
  return value => {
    if (re) { re.lastIndex = 0; return re.test(clean(value)) }
    if (name == null) return true
    // Whitespace normalization cannot introduce a missing word.
    const s = String(value ?? '')
    if (exact) return s.includes(first) && clean(s) === wanted
    // Whitespace can affect case conversion, e.g. a Greek final sigma.
    return clean(s).toLowerCase().includes(wanted)
  }
}

function skip(el) {
  const tag = el.localName
  return tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template'
}

function reader(skip, special) {
  const memo = new Map()
  // Custom elements and named form controls can shadow DOM properties.
  const content = special && Object.getOwnPropertyDescriptor(window.Node.prototype, 'textContent')?.get
  return function text(el, labelling = false) {
    if (el.nodeType === 3) return el.nodeValue
    if (el.nodeType !== 1 || skip(el)) return ''
    if (content && !special.has(el)) return content.call(el)
    if (labelling && el.matches('input,select,textarea,button')) return ''
    if (el.localName === 'input' && el.matches('input[type=button],input[type=submit],input[type=reset]')) return el.value
    if (!labelling && memo.has(el)) return memo.get(el)
    let result = ''
    for (const child of el.childNodes) result += text(child, labelling)
    if (!labelling) memo.set(el, result)
    return result
  }
}

function label(el, text) {
  const ids = el.getAttribute('aria-labelledby')
  return (ids && ids.split(/\s+/).map(id => document.getElementById(id)?.textContent).join(' ')) ||
    el.getAttribute('aria-label') || (el.labels?.length ? Array.from(el.labels, l => text(l, true)).join(' ') : null)
}

function byText(query, matcher, skip, reader) {
  // Native textContent is sufficient except where a subtree contains text
  // to omit or an input whose value contributes to its text.
  let special
  const node = window.Node?.prototype
  const parent = node && Object.getOwnPropertyDescriptor(node, 'parentElement')?.get
  if (parent && document.contentType === 'text/html') {
    special = new Set()
    for (const el of document.querySelectorAll('script,style,noscript,template,input[type=button],input[type=submit],input[type=reset]'))
      for (let p = el; p && !special.has(p); p = parent.call(p)) special.add(p)
  }
  const match = matcher(query), text = reader(skip, special)
  const all = document.querySelectorAll('body,body *'), parents = new Set(), found = []
  // Inside out, so a matching child rules out its ancestors before we read them.
  for (let i = all.length - 1; i >= 0; i--) {
    const el = all[i]
    if (parents.has(el) || skip(el) || !match(text(el))) continue
    for (let p = el.parentElement; p && !parents.has(p); p = p.parentElement) parents.add(p)
    // A named form control can appear in its own parentElement chain.
    if (!parents.has(el)) found.push(el)
  }
  return found.reverse()
}

function byRole(query, matcher, skip, reader, label, [css, tags, types]) {
  const { role, regex, name, includeHidden, checked, disabled, selected, level } = query
  const match = matcher(query), text = reader(skip)
  function hasRole(el) {
    const explicit = el.getAttribute('role')?.split(' ')[0]
    if (explicit) return explicit === role
    if (el.tagName === 'A') return role === 'link' && el.hasAttribute('href')
    if (el.tagName === 'SELECT') return role === (el.multiple || el.size > 1 ? 'listbox' : 'combobox')
    if (el.tagName === 'INPUT') return types.includes(el.type)
    if (role === 'heading') return /^H[1-6]$/.test(el.tagName)
    return tags.includes(el.tagName)
  }
  return Array.from(document.querySelectorAll(css)).filter(el => {
    if (skip(el) || !hasRole(el)) return false
    if (checked !== undefined && checked !== (el.checked ?? (el.getAttribute('aria-checked') === 'true'))) return false
    if (disabled !== undefined && disabled !== (el.matches(':disabled') || !!el.closest('[aria-disabled=true]'))) return false
    if (selected !== undefined && selected !== (el.selected ?? (el.getAttribute('aria-selected') === 'true'))) return false
    for (const state of ['expanded', 'pressed'])
      if (query[state] !== undefined && el.getAttribute('aria-' + state) !== String(query[state])) return false
    if (level && Number(el.getAttribute('aria-level') || el.tagName[1]) !== level) return false
    if ((regex || name != null) && !match(label(el, text) || el.getAttribute('alt') ||
      (el.matches('select,textarea') ? '' : String(text(el) ?? '').trim()) || el.getAttribute('title') || el.getAttribute('placeholder'))) return false
    return includeHidden || (!el.closest('[aria-hidden=true],[hidden],[inert]') &&
      getComputedStyle(el).visibility !== 'hidden' && el.getClientRects().length > 0)
  })
}

function byLabel(query, matcher, skip, reader, label) {
  const match = matcher(query), text = reader(skip)
  const css = '[aria-label],[aria-labelledby],button,input,select,textarea,output,meter,progress'
  return Array.from(document.querySelectorAll(css)).filter(el => {
    if (skip(el)) return false
    const name = label(el, text)
    return name != null && match(name)
  })
}

function byAttribute(query, matcher, skip) {
  const match = matcher(query), { kind } = query
  return Array.from(document.querySelectorAll('[' + CSS.escape(kind) + ']')).filter(el =>
    !skip(el) && el.hasAttribute(kind) && match(el.getAttribute(kind)))
}

export function selector(kind, name, options, role) {
  if (kind === 'role' && (typeof role !== 'string' || !role.trim())) throw new TypeError('Expected a role name')
  if ((kind !== 'role' || name !== undefined) && typeof name !== 'string' && !(name instanceof RegExp))
    throw new TypeError('Expected text or a regular expression')
  const matcher = name instanceof RegExp ? { regex: [name.source, name.flags] } : { name }
  return 'feather=' + JSON.stringify({ ...options, ...matcher, kind, role })
}

export const extended = css => /^(?:(?:feather|text|role|css|xpath)=|\/\/)/.test(css)

export function matches(css) {
  if (!extended(css)) return 'document.querySelectorAll(' + JSON.stringify(css) + ')'
  if (css.startsWith('css=')) return 'document.querySelectorAll(' + JSON.stringify(css.slice(4)) + ')'
  if (css.startsWith('//') || css.startsWith('xpath='))
    return '(' + xpath + ')(' + JSON.stringify(css.replace(/^xpath=/, '')) + ')'

  let query
  if (css.startsWith('feather=')) query = JSON.parse(css.slice(8))
  else if (css.startsWith('text=')) {
    const text = css.slice(5).trim()
    const quoted = /^(['"]).*\1$/s.test(text)
    query = { kind: 'text', name: quoted ? text.slice(1, -1) : text, exact: quoted }
  } else {
    const match = /^role=([\w-]+)(?:\[name=(['"])(.*?)\2\])?$/.exec(css)
    if (!match) throw new Error('Expected role=button[name="Save"]')
    query = { kind: 'role', role: match[1], name: match[3] }
  }
  const data = 'JSON.parse(' + JSON.stringify(JSON.stringify(query)) + ')'
  const call = (fn, ...extra) => '(' + fn + ')(' + [data, matcher, skip, ...extra].join(',') + ')'
  if (query.kind === 'text') return call(byText, reader)
  if (query.kind === 'label') return call(byLabel, reader, label)
  if (query.kind === 'role') return call(byRole, reader, label, JSON.stringify(candidates(query.role)))
  return call(byAttribute)
}
