/**
 * Status words the Bookshelf shows for one format of one title. The row of a title
 * can hold several formats, so this starts at the format's own label and widens
 * until a status appears. `shown` is false when the title has no such format;
 * `status` is empty when the status cannot be told apart from another format's.
 * `others` are the title's other formats.
 */
({ titleId, format }) => {
  const LABEL = { paperback: /\bpaperback\b/i, hardcover: /\bhardcover\b/i, kindle: /\b(?:kindle )?e-?book\b/i }
  const STATUS = {
    live: /\blive\b/i, 'in review': /\bin review\b/i, publishing: /\bpublishing\b/i, draft: /\bdraft\b/i,
    blocked: /\bblocked\b/i, unpublished: /\bunpublished\b(?! changes)/i,
  }
  const rows = [...document.querySelectorAll('tr')].filter((tr) => tr.id === titleId ||
    [...tr.querySelectorAll('a[href]')].some((a) => new RegExp(`/${titleId}(?:[/?#]|$)`).test(a.getAttribute('href'))))
    // Only the innermost row: a layout table may wrap the whole list.
    .filter((tr, _i, all) => !all.some((other) => other !== tr && tr.contains(other)))

  /** Text without links and buttons: "Create hardcover" is an offer, not a format. */
  const textOf = (node) => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent
    if (node.nodeType !== Node.ELEMENT_NODE || node.matches('a, button, [role=button], .a-button, .a-popover, script, style, [hidden]')) return ' '
    return ` ${[...node.childNodes].map(textOf).join('')} `
  }
  const formatsIn = (text) => Object.keys(LABEL).filter((name) => LABEL[name].test(text))

  const seen = new Set()
  let shown = false
  for (const row of rows) {
    const labels = [...row.querySelectorAll('*'), row].filter((el) => LABEL[format].test(textOf(el)) &&
      ![...el.children].some((child) => LABEL[format].test(textOf(child))))
    for (const label of labels) {
      shown = true
      for (let el = label; el && row.contains(el); el = el.parentElement) {
        const text = textOf(el)
        if (formatsIn(text).some((name) => name !== format)) break
        const words = Object.keys(STATUS).filter((name) => STATUS[name].test(text))
        if (words.length > 0) { seen.add(words.sort().join(' + ')); break }
      }
    }
  }
  const others = formatsIn(rows.map(textOf).join(' ')).filter((name) => name !== format)
  return { shown, others, status: seen.size === 1 ? [...seen][0] : '' }
}
