/**
 * In-page half of the write gate (see server/src/writeGate.ts). Runs before any
 * page script, in every frame, and swallows clicks on controls that change a
 * live book unless the Node side has armed exactly that control.
 *
 * It sits in the page because that is the one place every caller passes through:
 * a Playwright click, an injected el.click(), a key press and an implicit form
 * submit all end up as DOM events here.
 */
(cfg) => {
  if (window[cfg.key]) return

  const EVENTS = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'keydown', 'submit']
  const CONTROL = 'button, a, input, summary, [role=button], [role=link], [role=menuitem], .a-button'
  const DIALOG = '[role=dialog], [role=alertdialog], .a-popover, .a-modal, .a-popover-modal'
  const BUTTON_INPUT = /^(submit|button|image|reset)$/i
  let armed = null

  const norm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
  const parentOf = (el) => el.parentElement || (el.getRootNode() instanceof ShadowRoot ? el.getRootNode().host : null)
  const chainOf = (el) => {
    const chain = []
    for (let node = el; node; node = parentOf(node)) chain.push(node)
    return chain
  }

  /** The whole visible button: Amazon nests a real input inside span.a-button. */
  const rootOf = (el) => {
    const chain = chainOf(el)
    const control = chain.find((node) => node.matches(CONTROL))
    if (!control) return null
    return control.closest('.a-button') || control
  }

  const facetsOf = (root) => {
    const texts = []
    const ids = []
    const add = (list, value) => { const text = norm(value); if (text) list.push(text) }
    const parts = root.matches('.a-button')
      ? [root, ...root.querySelectorAll('input, button, a, .a-button-text')]
      : [root]
    for (const el of parts) {
      const text = norm(el.textContent)
      // A long link is a paragraph, not a button label.
      if (el.matches('button, [role=button], .a-button, .a-button-text') || text.length <= 120) add(texts, text)
      if ((el.tagName === 'INPUT' && BUTTON_INPUT.test(el.type)) || el.tagName === 'BUTTON') add(texts, el.value)
      for (const name of ['aria-label', 'title', 'alt']) add(texts, el.getAttribute(name))
      for (const id of norm(el.getAttribute('aria-labelledby')).split(' ').filter(Boolean)) {
        add(texts, document.getElementById(id)?.textContent)
      }
      add(ids, el.id)
      add(ids, el.getAttribute('name'))
      add(ids, el.getAttribute('data-testid'))
    }
    return { texts: [...new Set(texts)], ids: [...new Set(ids)] }
  }

  const isIrreversible = (root, { texts, ids }) => {
    const text = (pattern) => texts.some((value) => pattern.test(value))
    const id = (pattern) => ids.some((value) => pattern.test(value))
    if (text(/\b(?:un|re)?-?publish\b/i) || id(/publish(?!er|ing|ed)/i)) return true
    if (text(/^(?:un)?archive\b/i) || id(/archive[-_]title/i)) return true
    if (text(/^delete (?:the |this )?(?:paperback|hardcover|e-?book|kindle|title|draft|book)/i)) return true
    if (id(/(?:print|kindle|digital|hardcover)_delete|delete-title/i)) return true
    // KDP does not take an assigned ISBN back.
    if (text(/^(?:get (?:a )?free (?:kdp )?isbn|assign (?:me )?(?:a )?(?:free )?(?:kdp )?isbn)/i)) return true
    if (id(/isbn.*(?:btn|button)/i)) return true
    if (text(/^approve\b/i) || chainOf(root).some((el) => /printpreview_approve/i.test(el.id))) return true
    if (/\/bookshelf/i.test(location.pathname) && root.closest(DIALOG) &&
      text(/^(?:ok|yes|confirm|delete|remove|continue|submit)\b/i)) return true
    if (/(^|\.)advertising\.amazon\./i.test(location.hostname)) {
      if (text(/^(?:save|launch|submit|archive|delete|apply|confirm|pause|enable)\b/i)) return true
      if (id(/createCampaign|save_as_draft/i)) return true
    }
    if (/aplus|a-plus/i.test(location.hostname + location.pathname)) {
      if (text(/^(?:save|submit|apply|delete|upload|add|confirm)\b/i)) return true
    }
    return false
  }

  const isSave = ({ texts, ids }) =>
    texts.some((value) => /\bsave\b|^create (?:paperback|hardcover|(?:kindle )?e-?book)|^launch previewer/i.test(value)) ||
    ids.some((value) => /(?:^|[-_])save(?:[-_]|$)|print-preview.*announce/i.test(value))

  const inspect = (el) => {
    const root = rootOf(el)
    if (!root) {
      // Not a control by markup, but a short label may still carry a handler.
      const texts = chainOf(el).slice(0, 4).map((node) => norm(node.textContent)).filter((t) => t && t.length <= 60)
      const facets = { texts, ids: [norm(el.id)].filter(Boolean) }
      return { root: el, facets, irreversible: isIrreversible(el, facets), save: false }
    }
    if (root.tagName === 'INPUT' && !BUTTON_INPUT.test(root.type)) {
      return { root, facets: { texts: [], ids: [] }, irreversible: false, save: false }
    }
    const facets = facetsOf(root)
    return { root, facets, irreversible: isIrreversible(root, facets), save: isSave(facets) }
  }

  /** The element that takes the click. In Amazon's buttons an input lies over the label. */
  const targetOf = (el) => {
    const { root } = inspect(el)
    return root.matches('.a-button') ? root.querySelector('input, button, a') || root : root
  }

  const onEvent = (event) => {
    if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return
    const target = event.type === 'submit' ? event.submitter : event.composedPath()[0]
    if (!(target instanceof Element)) return
    if (event.type === 'keydown' && !rootOf(target)) return
    const seen = inspect(target)
    if (!(seen.irreversible || (cfg.access === 'read' && seen.save))) return
    if (cfg.access !== 'read' && armed && armed === seen.root) return
    event.preventDefault()
    event.stopImmediatePropagation()
    window[cfg.report]?.({
      event: event.type,
      label: seen.facets.texts[0] || seen.facets.ids[0] || 'unlabelled control',
      url: location.origin + location.pathname,
    })
  }

  /** document.open() (setContent) drops window listeners; adding twice is a no-op. */
  const attach = () => { for (const type of EVENTS) window.addEventListener(type, onEvent, true) }
  attach()

  Object.defineProperty(window, cfg.key, {
    value: Object.freeze({
      attach,
      describe: (el) => {
        const { root, facets, irreversible } = inspect(el)
        const box = root.getBoundingClientRect()
        const style = getComputedStyle(root)
        return {
          texts: facets.texts,
          ids: facets.ids,
          irreversible,
          visible: box.width > 0 && box.height > 0 && style.visibility !== 'hidden',
          enabled: !root.matches(':disabled, .a-button-disabled, [aria-disabled=true]') &&
            !root.querySelector('input:disabled, button:disabled'),
        }
      },
      target: targetOf,
      /** The dialog around a confirm button; only the button when there is none. */
      dialogOf: (el) => {
        const box = chainOf(el).find((node) => node.matches(DIALOG)) || inspect(el).root
        const all = [box, ...box.querySelectorAll('*')]
        return {
          text: norm(box.innerText),
          labels: all.filter((node) => node.matches('h1, h2, h3, h4, h5, h6, [role=heading], .a-popover-header, button, [role=button], .a-button-text')).map((node) => norm(node.textContent)),
          marks: all.flatMap((node) => [...node.attributes].map((mark) => mark.value)),
        }
      },
      sameControl: (a, b) => inspect(a).root === inspect(b).root,
      arm: (el) => { attach(); armed = inspect(el).root },
      disarm: () => { armed = null },
      click: (el) => {
        const target = targetOf(el)
        target.scrollIntoView({ block: 'center' })
        target.click()
      },
      /** Visible publish-like controls, for a clear message when no draft button exists. */
      irreversibleLabels: () => {
        const labels = new Set()
        for (const el of document.querySelectorAll(CONTROL)) {
          const seen = inspect(el)
          const box = seen.root.getBoundingClientRect()
          if (seen.irreversible && box.width > 0) labels.add(seen.facets.texts[0] || seen.facets.ids[0])
        }
        return [...labels]
      },
    }),
  })
}
