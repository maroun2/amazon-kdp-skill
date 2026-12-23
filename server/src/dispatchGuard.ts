import type { Request } from 'playwright'
import type { ApprovalIntent } from './approvals.js'

/**
 * What an approved click may send. The write gate compares every request that
 * follows the click with the approval, before it leaves the browser. A request
 * that names another title, format, action or value is stopped, and so is one that
 * does not say what it is about.
 *
 * Amazon's requests are not documented. So nothing here knows an endpoint: names
 * and values are looked for in the address, the query and the fields of the body.
 * docs/WRITE-PATHS.md lists the assumptions.
 */

/** One thing a request can say, e.g. its title id or its price in USD. */
export type Fact = {
  name: string
  /** What the request says about it; [] when it says nothing. */
  read: (sent: SentRequest) => string[]
  allowed: readonly string[]
}

export type Binding = {
  /** The approved target in words, for messages. */
  what: string
  /** One of these has to be named, by the request or by the address of its page. */
  target: Fact
  /** May be missing from a request, but never differ. */
  others: Fact[]
  /** The page the click is made on: its origin, and what its address has to name. */
  place?: { origin: string; names: Fact[] }
  /** There is no id yet that a request could name, so only a contradiction stops it. */
  unnamed?: boolean
  /** Requests may carry a file. */
  files?: boolean
}

type Field = { key: string; value: string; market: string }
export type SentRequest = { method: string; path: string[]; fields: Field[] }

const MARKET_NAMES = [['USD', 'US'], ['GBP', 'UK', 'GB'], ['EUR', 'DE', 'FR', 'ES', 'IT', 'NL', 'IE', 'BE'], ['CAD', 'CA'], ['JPY', 'JP'], ['AUD', 'AU'],
  ['PLN', 'PL'], ['SEK', 'SE'], ['BRL', 'BR'], ['MXN', 'MX'], ['INR', 'IN']]
const marketOf = (text: string): string =>
  text.toUpperCase().split(/[^A-Z]+/).find((word) => MARKET_NAMES.some((names) => names.includes(word))) ?? ''
const sameMarket = (a: string, b: string): boolean =>
  a === b || MARKET_NAMES.some(([currency, ...countries]) => [currency, ...countries].includes(a) && [currency, ...countries].includes(b) && (a === currency || b === currency))

/** data[print_book][list_price][USD][amount] and {"listPrice": {"amount": 1}} alike become dotted names. */
const dotted = (key: string): string => key.replace(/[[\]]+/g, '.').replace(/\.+/g, '.').replace(/^\.|\.$/g, '').replace(/\.?-(?:radio|check)$/, '')

function collect(value: unknown, key: string, market: string, into: Field[], depth = 0): void {
  if (value === null || value === undefined || depth > 40) return
  if (typeof value === 'object') {
    const entries = Object.entries(value)
    // {"marketplace": "US", "price": 9.99}: the market stands beside the price.
    const beside = Array.isArray(value) ? '' : entries.filter(([k, v]) => typeof v === 'string' && /currency|market|country/i.test(k)).map(([, v]) => marketOf(String(v))).find(Boolean)
    for (const [k, v] of entries) {
      const name = Array.isArray(value) ? key : key ? `${key}.${dotted(k)}` : dotted(k)
      collect(v, name, marketOf(k) || beside || market, into, depth + 1)
    }
    return
  }
  const text = String(value).trim()
  if (/^[{[]/.test(text)) {
    try { return collect(JSON.parse(text), key, market, into, depth + 1) } catch { /* plain text */ }
  }
  into.push({ key, value: text, market })
}

function readBody(body: string, type: string): Field[] | null {
  const fields: Field[] = []
  if (!body.trim()) return fields
  if (/^\s*[{[]/.test(body)) {
    try { collect(JSON.parse(body), '', '', fields); return fields } catch { return null }
  }
  const boundary = type.match(/^multipart\/form-data;.*boundary="?([^";]+)/i)?.[1]
  if (boundary) {
    for (const part of body.split(`--${boundary}`)) {
      const name = part.match(/content-disposition:[^\r\n]*\bname="([^"]*)"/i)?.[1]
      if (name !== undefined) collect({ [name]: part.split(/\r?\n\r?\n/).slice(1).join('\n\n') }, '', '', fields)
    }
    return fields
  }
  if (/^[^\s=&]+=/.test(body) && (/urlencoded/i.test(type) || !/\s/.test(body.trim()))) {
    for (const [name, value] of new URLSearchParams(body)) collect({ [name]: value }, '', '', fields)
    return fields
  }
  return null
}

/** Null when the request has a body that cannot be read, so nothing is known about it. */
export function readRequest(method: string, rawUrl: string, body: string | null, headers: Record<string, string> = {}): SentRequest | null {
  const url = new URL(rawUrl)
  if (body === null && (Number(headers['content-length'] ?? 0) > 0 || headers['content-type'])) return null
  const fields = readBody(body ?? '', headers['content-type'] ?? '')
  if (!fields) return null
  for (const [name, value] of url.searchParams) collect({ [name]: value }, 'query', '', fields)
  return { method: method.toUpperCase(), path: url.pathname.split('/').filter(Boolean).map((part) => { try { return decodeURIComponent(part) } catch { return part } }), fields }
}

const lastName = (key: string): string => (key.split('.').filter((part) => !/^\d*$/.test(part)).pop() ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase()
const words = (text: string): string[] => text.split(/[^A-Za-z0-9]+/).filter(Boolean)

/** Looks like a KDP title id. An ASIN names a product, not a title. */
const isTitleId = (text: string): boolean => /^(?=.*\d)(?=.*[A-Z])[A-Z0-9]{10,14}$/.test(text) && !/^B0[A-Z0-9]{8}$/.test(text)
const TITLE_KEY = /^(?:(?:title|titleset|item|itemset|document|book|draft|work)?s?ids?|titles?|items?|documents?|books?)$/
const NOT_A_TITLE = /market|merchant|customer|session|request|token|asin|isbn|ref$/i

export const titleFact = (titleId: string): Fact => ({
  name: 'title',
  allowed: [titleId],
  read: ({ path, fields }) => [
    ...path.flatMap(words),
    ...fields.filter(({ key }) => (key.startsWith('query.') ? !NOT_A_TITLE.test(key) : TITLE_KEY.test(lastName(key)))).flatMap(({ value }) => words(value)),
  ].filter((word) => word === titleId || isTitleId(word)),
})

const ACTION_WORD = /(?:un)?publish(?!e[rd]|ing)|(?:un)?archive(?![dr])|delete(?!d)/g
const actionWords = (text: string): string[] => text.toLowerCase().match(ACTION_WORD) ?? []
/** The words that a request for this action may use. Other actions of the list must not appear. */
const ACTION_WORDS: Partial<Record<string, string[]>> = { publish: ['publish'], unpublish: ['unpublish'], archive: ['archive'], delete: ['delete'] }
const actionFact = (action: string): Fact => ({
  name: 'action',
  allowed: ACTION_WORDS[action] ?? [],
  read: ({ method, path, fields }) => [
    ...(method === 'DELETE' ? ['delete'] : []), ...path.flatMap(actionWords),
    ...fields.filter(({ key }) => /^(?:action|operation|command|event|method|verb)(?:type|name)?$/.test(lastName(key))).flatMap(({ value }) => actionWords(value)),
  ],
})

const FORMATS: Array<[string, RegExp]> = [['kindle', /^(?:kindle|e-?book|digital)$/i], ['paperback', /^paperback$/i], ['hardcover', /^hard(?:cover|back)$/i]]
const formatWords = (text: string): string[] => words(text).flatMap((word) => FORMATS.filter(([, is]) => is.test(word)).map(([name]) => name))
/** Archiving works on the whole title, so any format may be named. */
const formatFact = (format: string): Fact => ({
  name: 'format', allowed: [format],
  read: ({ path, fields }) => [
    ...path.flatMap(formatWords),
    ...fields.filter(({ key }) => /^(?:book|product|binding)?(?:format|type|binding)$/.test(lastName(key))).flatMap(({ value }) => formatWords(value)),
  ],
})

const CURRENCY = new RegExp(`^(?:${MARKET_NAMES.map(([currency]) => currency).join('|')}|(?:US|CA|AU|MX|[CAR])?\\$|\\p{Sc}|zł|kr)|(?:${MARKET_NAMES.map(([currency]) => currency).join('|')}|\\p{Sc}|zł|kr)$`, 'giu')
/** "1,299.00", "1 299,00", "1.299,00" and "$9.99 USD" as "1299.00" and "9.99". '' when it is no amount for certain, e.g. "9.990". */
const amount = (text: string): string => {
  const plain = text.trim().replace(CURRENCY, '').trim().replace(CURRENCY, '').trim().replace(/\s/g, ' ')
  const decimal = plain.match(/^(\d+)(?:[.,](\d{1,2}))?$/)
  // One kind of separator between groups of three, another one before the decimals.
  const grouped = plain.match(/^([1-9]\d{0,2}(?:([ ,.])\d{3})(?:\2\d{3})*)(?:(?!\2)[.,](\d{1,2}))?$/)
  // A single dot before three digits is a thousand in one country and a decimal in another.
  if (!decimal && (!grouped || /^\d+\.\d{3}$/.test(plain))) return ''
  const [whole, cents = ''] = decimal ? [decimal[1], decimal[2]] : [grouped![1].replace(/\D/g, ''), grouped![3]]
  return Number(`${whole}.${cents || '0'}`).toFixed(2)
}
/** The value is meant as an amount and cannot be read as one. Words beside it, like its market or type, are not meant so. */
const unreadable = ({ key, value }: Field): boolean => {
  if (!value || amount(value)) return false
  const name = lastName(key)
  return /\d/.test(value) ? !/market|country|(?<!b)id$|date$/.test(name)
    : /(?:price|bid|budget|amount|value|clusive)$/.test(name) || marketOf(key.split('.').pop() ?? '') !== ''
}
const isPrice = (key: string): boolean => /price/i.test(key) && !/min|max|cost|royalt|tax|currency|price_?id/i.test(key.replace(/tax_?|vat_?/gi, ''))

/** Prices may be listed by currency while the approval lists countries that share it. */
const sharedWith = (market: string, prices: ReadonlyArray<readonly [string, string]>): string[] =>
  prices.filter(([other]) => sameMarket(market, other)).map(([, price]) => price)
/** Prices the request names, as "USD 9.99"; only the amount when it does not say for which market. */
const priceFact = (market: string, price: string, prices: ReadonlyArray<readonly [string, string]>): Fact => ({
  name: `prices.${market}`,
  allowed: [price],
  read: ({ fields }) => fields.filter(({ key }) => isPrice(key)).flatMap((field) => {
    const named = amount(field.value)
    if (!named) return []
    if (field.market === market) return [named]
    const possible = field.market ? sharedWith(field.market, prices) : prices.map(([, one]) => one)
    if (field.market && !sameMarket(field.market, market)) return []
    return named === price || !possible.includes(named) ? [named] : []
  }),
})
const strangePrices = (markets: readonly string[]): Fact => ({
  name: 'prices of other markets', allowed: [],
  read: ({ fields }) => fields.filter(({ key, value, market }) => isPrice(key) && market && amount(value) && !markets.some((m) => sameMarket(m, market)))
    .map(({ market, value }) => `${market} ${value}`),
})

/** A price field with something else than an amount in it, whatever market it is for. */
const unreadablePrices = (prices: ReadonlyArray<readonly [string, string]>): Fact => ({
  name: 'price', allowed: prices.map(([, price]) => price).filter(Boolean),
  read: ({ fields }) => fields.filter((field) => isPrice(field.key) && unreadable(field)).map(({ value }) => value),
})

const named = (name: string, keys: RegExp, allowed: string, clean: (value: string) => string): Fact =>
  ({ name, allowed: [clean(allowed)], read: ({ fields }) => fields.filter(({ key }) => keys.test(lastName(key))).map(({ value }) => clean(value)).filter(Boolean) })
const plain = (value: string): string => value.replace(/\s+/g, ' ').trim()

/** Text fields of the setup form, by the last part of their name. */
const DETAIL_FIELDS: Record<string, string> = {
  title: 'title', subtitle: 'subtitle', description: 'description', publisher: 'publisher_label', edition: 'edition_number', series: 'series_title', seriesNumber: 'series_number',
  authorFirstName: 'primary_author.first_name', authorLastName: 'primary_author.last_name',
}

/** The values of a publish approval that a publish request can carry. */
function publishFacts(values: Record<string, unknown>): Fact[] {
  const pricing = (values.pricing ?? {}) as Record<string, unknown>
  const details = (values.details ?? {}) as Record<string, unknown>
  const listed = Object.entries((pricing.prices ?? {}) as Record<string, string>)
  // A price that the page did not show is in the approval as "not checked".
  // One that cannot be read stays as '': no request agrees with it.
  const prices = listed.filter(([, price]) => price && price !== 'not checked').map(([market, price]) => [market, amount(String(price))] as const)
  const known = (value: unknown): value is string | boolean => value !== undefined && value !== 'not checked' && !Array.isArray(value)
  const facts = [unreadablePrices(prices), ...prices.map(([market, price]) => priceFact(market, price, prices))]
  if (prices.length > 0) facts.push(strangePrices(listed.map(([market]) => market)))
  if (known(pricing.territory)) facts.push(named('territory', /^(?:territory(?:selection)?(?:type)?|worldwiderights)$/, String(pricing.territory), (v) => (v === 'true' ? 'worldwide' : v === 'false' ? 'individual' : v)))
  if (known(pricing.royalty)) facts.push(named('royalty', /^royalty(?:plan|rate)$/, String(pricing.royalty), (v) => v.match(/70|35/)?.[0] ?? v))
  if (known(pricing.homeMarketplace)) facts.push(named('homeMarketplace', /^homemarketplace$/, String(pricing.homeMarketplace), plain))
  if (known(pricing.kdpSelect)) facts.push(named('kdpSelect', /^(?:isselect|kdpselect(?:enrolled)?)$/, String(pricing.kdpSelect), (v) => (/^(?:true|on|1)$/.test(v) ? 'true' : 'false')))
  for (const [name, field] of Object.entries(DETAIL_FIELDS)) {
    const value = details[name]
    // Only names of KDP's own form: elsewhere "title" can mean anything.
    const key = new RegExp(`^data\\.(?:\\w+\\.)?${field.replace('.', '\\.')}$`)
    if (known(value)) facts.push({ name, allowed: [value === '(empty)' ? '' : plain(String(value))], read: ({ fields }) => fields.filter((f) => key.test(f.key)).map((f) => plain(f.value)) })
  }
  return facts
}

/** Ids by the name of their field, or by the part of the address before them. */
const idFact = (name: string, keys: RegExp, before: string | null, allowed: string): Fact => ({
  name, allowed: [allowed],
  read: ({ path, fields }) => [
    ...(before ? path.flatMap((part, i) => (path[i - 1] === before ? [part] : [])) : []),
    ...fields.filter(({ key }) => keys.test(lastName(key))).map(({ value }) => value),
  ].filter(Boolean),
})
const NOT_THE_VALUE = /suggest|recommend|min|max|range|adjust|placement|percent|strateg|current|old|previous|currency|(?<!b)id$|type$|status|state/i
/** An amount of money by the word in its field name. */
const moneyFact = (name: string, key: RegExp, allowed: string): Fact => ({
  name, allowed: [amount(allowed)],
  read: ({ fields }) => fields.filter((f) => key.test(f.key) && !NOT_THE_VALUE.test(f.key)).map((f) => (unreadable(f) ? f.value : amount(f.value))).filter(Boolean),
})
const isAsin = (word: string): boolean => /^B0[A-Z0-9]{8}$/.test(word)
/** Products by ASIN. One that looks like an ISBN counts only in a field that is called so. */
const productFact = (asin: string): Fact => ({
  name: 'product', allowed: [asin],
  read: ({ path, fields }) => [
    ...path.flatMap(words).filter((word) => isAsin(word) || word === asin),
    ...fields.flatMap(({ key, value }) => (/asin/i.test(key) ? words(value).filter((word) => isAsin(word) || /^\d{9}[\dX]$/.test(word)) : isAsin(value) ? [value] : [])),
  ],
})

const ADS = 'https://advertising.amazon.com'
const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** Ads console: the address of the page names campaign, ad group and account. */
function adsBinding(what: string, { action, titleId, values }: ApprovalIntent, write: string): Binding {
  const entity = text(values.entityId) ? [idFact('account', /^(?:entity|advertiser)(?:id)?$/, null, text(values.entityId))] : []
  if (action !== 'ads-bids') {
    const money = [moneyFact('default bid', /bid/i, text(values.defaultBidUsd)), moneyFact('daily budget', /budget/i, text(values.dailyBudgetUsd))].filter((fact) => fact.allowed[0])
    return { what, target: productFact(titleId), others: [...entity, ...money], unnamed: true }
  }
  const campaign = idFact('campaign', /^campaigns?(?:ids?)?$/, 'campaigns', titleId)
  const group = idFact('ad group', /^adgroups?(?:ids?)?$/, 'ad-groups', text(values.adGroupId))
  const bid = text((values.bidsUsd as Record<string, unknown> | undefined)?.[write.replace(/^Save /, '')]).split(' -> ')[1]
  return { what, target: campaign, others: [group, ...entity, ...(bid ? [moneyFact('bid', /bid/i, bid)] : [])], place: { origin: ADS, names: [campaign, group, ...entity] } }
}

/** A+ projects have an id of their own, in one or more parts of the address. */
function aplusBinding(what: string, { titleId, values }: ApprovalIntent): Binding {
  const parts = text(values.projectId).split('/').filter(Boolean)
  const project: Fact = {
    name: 'A+ project', allowed: parts,
    read: ({ path, fields }) => [
      ...path.filter((part) => parts.includes(part)),
      ...fields.filter(({ key, value }) => parts.includes(value) || /^(?:project|contentreference|contentdocument|document)(?:key|id)?$/.test(lastName(key))).map(({ value }) => value),
    ].filter(Boolean),
  }
  return { what, target: project, others: [productFact(titleId)] }
}

/** What the requests of this approved action have to agree with. `write`: which one of an approved run. */
export function bindingOf(intent: ApprovalIntent, write = ''): Binding {
  const { action, titleId, format, values } = intent
  const what = write ? `${write} (${titleId})` : `${action} ${titleId} (${format})`
  if (action.startsWith('ads-')) return adsBinding(what, intent, write)
  if (action === 'aplus-submit') return aplusBinding(what, intent)
  if (action === 'aplus-draft') return { what, target: { name: 'A+ project', allowed: [titleId], read: () => [] }, others: [], unnamed: true, files: true }
  return {
    what,
    target: titleFact(titleId),
    others: [
      actionFact(action),
      ...(action !== 'archive' && FORMATS.some(([name]) => name === format) ? [formatFact(format)] : []),
      ...(action === 'publish' ? publishFacts(values) : []),
    ],
  }
}

export type Verdict =
  | { is: 'approved' }
  /** Names something else. Nothing after it may be sent either. */
  | { is: 'other'; why: string }
  /** Does not say what it is about. */
  | { is: 'silent'; why: string }

/**
 * `pageUrl` is the address of the page that sends it. `targetSeen`: the page itself was
 * checked to be of the target. `mustCarry`: names of facts that are saved nowhere yet,
 * so that only the request can prove them.
 */
export function judge(binding: Binding, request: Pick<Request, 'method' | 'url' | 'headers' | 'postData'>, context: {
  pageUrl: string; targetSeen: boolean; mustCarry: readonly string[]
}): Verdict {
  let sent: SentRequest | null
  try { sent = readRequest(request.method(), request.url(), request.postData(), request.headers()) } catch { sent = null }
  const origin = /^https?:/.test(context.pageUrl) ? new URL(context.pageUrl).origin : 'none'
  if (binding.place && origin !== binding.place.origin) return { is: 'other', why: `its page is on ${origin}, not on ${binding.place.origin}` }
  if (!sent && binding.files) return { is: 'approved' }
  if (!sent) return { is: 'silent', why: `its content cannot be read, so it does not name ${binding.target.allowed.join(' or ')}` }
  const page = readRequest('GET', /^https?:/.test(context.pageUrl) ? context.pageUrl : 'https://none.invalid/', '')!
  for (const from of [sent, { ...page, fields: page.fields }]) {
    const other = binding.target.read(from).find((id) => !binding.target.allowed.includes(id))
    if (other) return { is: 'other', why: `it names the ${binding.target.name} ${other}, approved is ${binding.target.allowed.join(' or ')}` }
  }
  for (const fact of binding.place?.names ?? []) {
    const says = fact.read(page)
    if (says.length === 0 || says.some((value) => !fact.allowed.includes(value))) {
      return { is: 'other', why: `its page is of the ${fact.name} ${says.join(', ') || '(none)'}, approved is ${fact.allowed.join(' or ')}` }
    }
  }
  const missing: string[] = []
  for (const fact of binding.others) {
    const says = fact.read(sent)
    const wrong = says.find((value) => !fact.allowed.includes(value))
    if (wrong !== undefined) return { is: 'other', why: `it says ${fact.name} ${wrong}, approved is ${fact.allowed.join(' or ') || 'nothing of that kind'}` }
    if (says.length === 0 && context.mustCarry.includes(fact.name)) missing.push(fact.name)
  }
  if (!context.targetSeen && !binding.unnamed && binding.target.read(sent).length === 0 && binding.target.read(page).length === 0) {
    return { is: 'silent', why: `it does not name ${binding.target.allowed.join(' or ')}` }
  }
  const unknown = context.mustCarry.filter((name) => !binding.others.some((fact) => fact.name === name))
  if (missing.length + unknown.length > 0) return { is: 'silent', why: `it does not carry ${[...missing, ...unknown].join(', ')}, and the saved draft has another value` }
  return { is: 'approved' }
}

/** What an "Are you sure?" dialog shows. `labels`: headings and buttons, `marks`: attribute values. */
export type DialogText = { text: string; labels: string[]; marks: string[] }

/** Why this dialog is not the one that was asked for, or null. A dialog that names no title is fine: its request is checked. */
export function dialogConflict(binding: Binding, dialog: DialogText): string | null {
  const says = (path: string[]): SentRequest => ({ method: 'GET', path, fields: [] })
  const facts: Array<[Fact, string[]]> = [[binding.target, [dialog.text, ...dialog.marks]]]
  for (const fact of binding.others) {
    if (fact.name === 'action') facts.push([fact, dialog.labels])
    if (fact.name === 'format') facts.push([fact, dialog.labels])
  }
  for (const [fact, shown] of facts) {
    const other = fact.read(says(shown)).find((value) => !fact.allowed.includes(value))
    if (other) return `The confirmation dialog names the ${fact.name} ${other}, approved is ${binding.what}`
  }
  return null
}
