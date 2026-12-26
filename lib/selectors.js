// Serialized into the page. Resolve on every probe so a framework can replace
// the element during a wait without leaving a stale remote handle behind.
export function selectAll(css) {
  if (css.startsWith('css=')) return document.querySelectorAll(css.slice(4))
  if (css.startsWith('//') || css.startsWith('xpath=')) {
    const result = document.evaluate(css.replace(/^xpath=/, ''), document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE)
    return Array.from({ length: result.snapshotLength }, (_, i) => result.snapshotItem(i))
  }
  let query
  if (css.startsWith('feather=')) query = JSON.parse(css.slice(8))
  else if (css.startsWith('text=')) {
    const text = css.slice(5).trim()
    const quoted = /^(['"]).*\1$/s.test(text)
    query = { kind: 'text', name: quoted ? text.slice(1, -1) : text, exact: quoted }
  } else if (css.startsWith('role=')) {
    const match = /^role=([\w-]+)(?:\[name=(['"])(.*?)\2\])?$/.exec(css)
    if (!match) throw new Error('Expected role=button[name="Save"]')
    query = { kind: 'role', role: match[1], name: match[3] }
  } else return document.querySelectorAll(css)

  const { kind, role, name, exact, regex, level, includeHidden, checked, disabled } = query
  const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim()
  const re = regex && new RegExp(...regex)
  function match(value) {
    if (re) { re.lastIndex = 0; return re.test(clean(value)) }
    if (name == null) return true
    return exact ? clean(value) === clean(name) : clean(value).toLowerCase().includes(clean(name).toLowerCase())
  }
  const implicit = { BUTTON: 'button', IMG: 'img', TEXTAREA: 'textbox', NAV: 'navigation', MAIN: 'main',
    UL: 'list', OL: 'list', LI: 'listitem', TR: 'row', TD: 'cell', TABLE: 'table', DIALOG: 'dialog',
    OPTION: 'option', PROGRESS: 'progressbar', SUMMARY: 'button', ASIDE: 'complementary', ARTICLE: 'article' }
  function roleOf(el) {
    const explicit = el.getAttribute('role')?.split(' ')[0]
    if (explicit) return explicit
    if (/^H[1-6]$/.test(el.tagName)) return 'heading'
    if (el.tagName === 'A' && el.hasAttribute('href')) return 'link'
    if (el.tagName === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox'
    if (el.tagName === 'INPUT') return { text: 'textbox', email: 'textbox', tel: 'textbox', url: 'textbox',
      checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox',
      button: 'button', submit: 'button', reset: 'button', image: 'button' }[el.type]
    return implicit[el.tagName]
  }
  // Ancestor textContent includes inline scripts and styles. Build the visible
  // text from children once, keeping labels independent of control values.
  const memo = new Map()
  function text(el, labelling = false) {
    if (el.nodeType === 3) return el.nodeValue
    if (el.nodeType !== 1 || el.matches('script,style,noscript,template')) return ''
    if (labelling && el.matches('input,select,textarea,button')) return ''
    if (el.matches('input[type=button],input[type=submit],input[type=reset]')) return el.value
    if (!labelling && memo.has(el)) return memo.get(el)
    let result = ''
    for (const child of el.childNodes) result += text(child, labelling)
    if (!labelling) memo.set(el, result)
    return result
  }
  function label(el) {
    const ids = el.getAttribute('aria-labelledby')
    return (ids && ids.split(/\s+/).map(id => document.getElementById(id)?.textContent).join(' ')) ||
      el.getAttribute('aria-label') || (el.labels?.length ? Array.from(el.labels, l => text(l, true)).join(' ') : null)
  }
  const candidates = kind === 'role'
    ? '[role],a[href],button,input,textarea,select,summary,img,nav,main,aside,article,' +
      'ul,ol,li,tr,td,table,dialog,option,progress,h1,h2,h3,h4,h5,h6'
    : kind === 'label'
      ? '[aria-label],[aria-labelledby],button,input,select,textarea,output,meter,progress'
      : kind === 'text' ? 'body,body *' : '[' + CSS.escape(kind) + ']'
  const found = Array.from(document.querySelectorAll(candidates)).filter(el => {
    if (el.matches('script,style,noscript,template')) return false
    if (kind === 'text') return match(text(el))
    if (kind === 'label') {
      const name = label(el)
      return name != null && match(name)
    }
    if (kind !== 'role') return el.hasAttribute(kind) && match(el.getAttribute(kind))
    if (roleOf(el) !== role) return false
    if (checked !== undefined && checked !== (el.checked ?? (el.getAttribute('aria-checked') === 'true'))) return false
    if (disabled !== undefined && disabled !== (el.matches(':disabled') || !!el.closest('[aria-disabled=true]'))) return false
    if (query.selected !== undefined && query.selected !== (el.selected ?? (el.getAttribute('aria-selected') === 'true'))) return false
    for (const state of ['expanded', 'pressed'])
      if (query[state] !== undefined && el.getAttribute('aria-' + state) !== String(query[state])) return false
    if (level && Number(el.getAttribute('aria-level') || el.tagName[1]) !== level) return false
    if (!includeHidden && (el.closest('[aria-hidden=true],[hidden],[inert]') ||
      getComputedStyle(el).visibility === 'hidden' || !el.getClientRects().length)) return false
    return (!re && name == null) || match(label(el) || el.getAttribute('alt') ||
      (el.matches('select,textarea') ? '' : clean(text(el))) || el.getAttribute('title') || el.getAttribute('placeholder'))
  })
  if (kind !== 'text') return found
  // Only the innermost matching element, never its matching ancestors.
  const parents = new Set()
  for (const el of found) for (let p = el.parentElement; p && !parents.has(p); p = p.parentElement) parents.add(p)
  return found.filter(el => !parents.has(el))
}

export function selector(kind, name, options, role) {
  if (kind === 'role' && (typeof role !== 'string' || !role.trim())) throw new TypeError('Expected a role name')
  if ((kind !== 'role' || name !== undefined) && typeof name !== 'string' && !(name instanceof RegExp))
    throw new TypeError('Expected text or a regular expression')
  const matcher = name instanceof RegExp ? { regex: [name.source, name.flags] } : { name }
  return 'feather=' + JSON.stringify({ ...options, ...matcher, kind, role })
}

export const extended = css => /^(?:(?:feather|text|role|css|xpath)=|\/\/)/.test(css)
export const matches = css => extended(css)
  ? '(' + selectAll + ')(' + JSON.stringify(css) + ')'
  : 'document.querySelectorAll(' + JSON.stringify(css) + ')'
