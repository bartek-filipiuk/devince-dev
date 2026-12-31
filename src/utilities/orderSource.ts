/**
 * Where a paid order came from: the UTM values of the visit. They travel checkout form -> Stripe session metadata
 * -> webhook -> the orders ledger, as campaign labels only. A value that does not look like a label is dropped,
 * never an error: the source must not cost a sale.
 */
const KEYS = { utm_source: 'utmSource', utm_medium: 'utmMedium', utm_campaign: 'utmCampaign', utm_content: 'utmContent' } as const

export type UtmParam = keyof typeof KEYS
export type OrderSource = Partial<Record<(typeof KEYS)[UtmParam], string>>

export const UTM_PARAMS = Object.keys(KEYS) as UtmParam[]

// Letters, digits and the punctuation of ad names. No "@": an e-mail address is not a source.
const LABEL = /^[\p{L}\p{N} _.,:|+/()[\]-]{1,150}$/u

/** The usable UTM values of a form, a JSON body or a session's metadata, under the same names. */
export function utmLabels(input: Partial<Record<UtmParam, unknown>> | null | undefined): Partial<Record<UtmParam, string>> {
  const out: Partial<Record<UtmParam, string>> = {}
  for (const key of UTM_PARAMS) {
    const raw = input?.[key]
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (LABEL.test(value)) out[key] = value
  }
  return out
}

/** The ledger's fields from a session's metadata; empty for an order without a source. */
export function orderSource(metadata: Record<string, string> | null | undefined): OrderSource {
  return Object.fromEntries(Object.entries(utmLabels(metadata)).map(([key, value]) => [KEYS[key as UtmParam], value]))
}
