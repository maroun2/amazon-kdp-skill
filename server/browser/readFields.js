/**
 * Read form fields of a KDP setup page. `fields` maps a name to the field-name
 * endings it may have, e.g. { title: ['[title]'] }. The prefix differs by format.
 * Result: the value, '' when the field is there but empty, null when it is not there.
 */
(fields) => {
  const PREFIXES = ['data[print_book]', 'data[hardcover_book]', 'data[digital]', 'data', 'data[view]']
  const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()

  const read = (name) => {
    const found = [...document.querySelectorAll(`[name="${name}"]`)]
    if (found.length === 0) return null
    const radios = found.filter((el) => el.type === 'radio')
    if (radios.length > 0) return clean(radios.find((el) => el.checked)?.value)
    const plain = found.find((el) => el.type !== 'checkbox')
    if (!plain) return String(found.some((el) => el.checked))
    if (plain.tagName === 'SELECT') return clean(plain.options[plain.selectedIndex]?.text)
    return clean(plain.value)
  }

  const out = {}
  for (const [key, endings] of Object.entries(fields)) {
    let value = null
    for (const ending of endings) {
      for (const prefix of PREFIXES) {
        const seen = read(prefix + ending)
        // A radio group and its hidden twin may both exist; prefer the one that has a value.
        if (seen !== null && (value === null || value === '')) value = seen
      }
    }
    out[key] = value
  }
  return out
}
