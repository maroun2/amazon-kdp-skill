(changes) => {
  const filled = []
  const skipped = []

  const dispatch = (el) => {
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }

  const clickRadio = (name, value) => {
    const el = document.querySelector(`input[name="${name}"][value="${value}"]`)
    if (el) {
      el.checked = true
      dispatch(el)
      return true
    }
    return false
  }

  const setHidden = (name, value) => {
    const el = document.querySelector(`input[name="${name}"]`)
    if (el) {
      el.value = String(value)
      dispatch(el)
      return true
    }
    return false
  }

  if (changes.trimWidthIn !== undefined && changes.trimHeightIn !== undefined) {
    const w = Math.round(Number(changes.trimWidthIn) * 100)
    const h = Math.round(Number(changes.trimHeightIn) * 100)
    const label = `${changes.trimWidthIn} x ${changes.trimHeightIn}`
    let ok =
      setHidden('data[print_book][trim_size][width]', w) &&
      setHidden('data[print_book][trim_size][height]', h)
    for (const el of document.querySelectorAll('button, a, label, span')) {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim()
      if (text.includes(label) || text === `${changes.trimWidthIn}" x ${changes.trimHeightIn}"`) {
        el.click()
        ok = true
        break
      }
    }
    if (ok) filled.push('trimSize')
    else skipped.push('trimSize')
  }

  if (changes.inkAndPaper !== undefined) {
    const aliases = {
      premium_color: ['COLOR_COLOR', 'premium_color'],
      standard_color: ['COLOR_WHITE', 'standard_color'],
      black_and_white: ['BW_WHITE', 'BW_CREAM', 'black_and_white'],
    }
    const candidates =
      aliases[changes.inkAndPaper] || [changes.inkAndPaper]
    let ok = false
    for (const val of candidates) {
      if (clickRadio('data[print_book][ink_and_paper]', val)) {
        ok = true
        break
      }
    }
    if (ok) filled.push('inkAndPaper')
    else skipped.push('inkAndPaper')
  }

  if (changes.interiorHasBleed !== undefined) {
    if (
      clickRadio(
        'data[print_book][interior_has_bleed]',
        changes.interiorHasBleed ? 'true' : 'false',
      )
    ) {
      filled.push('interiorHasBleed')
    } else skipped.push('interiorHasBleed')
  }

  if (changes.coverFinish !== undefined) {
    if (clickRadio('data[print_book][cover_finish]', changes.coverFinish)) {
      filled.push('coverFinish')
    } else skipped.push('coverFinish')
  }

  if (changes.hasPublisherBarcode !== undefined) {
    const val = changes.hasPublisherBarcode ? 'true' : 'false'
    const stored = setHidden('data[print_book][has_publisher_barcode]', val)
    const check = document.getElementById('data-print-book-has-publisher-barcode')
    if (check) {
      check.checked = changes.hasPublisherBarcode
      dispatch(check)
    }
    if (stored || check) filled.push('hasPublisherBarcode')
    else skipped.push('hasPublisherBarcode')
  }

  const setSelectById = (id, value) => {
    const el = document.getElementById(id)
    if (!el) return false
    el.value = value
    dispatch(el)
    return true
  }

  // Each answer has a hidden field that KDP saves; the select only shows it.
  const QUESTIONNAIRE = 'data[print_book][generative_ai_questionnaire]'
  const answers = {
    aiTextAmount: ['[text][amount_and_editing]', 'generative-ai-questionnaire-text'],
    aiTextTool: ['[text][tools][0]'],
    aiImagesAmount: ['[images][amount_and_editing]', 'generative-ai-questionnaire-images'],
    aiImagesTool: ['[images][tools][0]'],
    aiTranslationsAmount: ['[translations][amount_and_editing]', 'generative-ai-questionnaire-translations'],
    containsAiContent: ['[contains_ai_content]'],
  }
  for (const [name, [field, select]] of Object.entries(answers)) {
    if (changes[name] === undefined) continue
    const value = typeof changes[name] === 'boolean' ? (changes[name] ? 'YES' : 'NO') : changes[name]
    if (select) setSelectById(select, value)
    if (setHidden(QUESTIONNAIRE + field, value)) filled.push(name)
    else skipped.push(name)
  }

  return { filled, skipped }
}
