import { createHash } from 'node:crypto'
import type Stripe from 'stripe'

/**
 * Meta Conversions API: a server-side `Purchase` for buyers who consented to the
 * Meta pixel on the landing (art. 399 PKE + the landing's privacy policy).
 *
 * Consent travels with the order: the landing's checkout form posts
 * metaConsent/fbp/fbc, /api/courses/checkout stamps them into the Stripe session
 * metadata (metaCheckoutMetadata), and the webhook sends the event after the
 * grant (sendMetaPurchase). No consent stamp, no event.
 */

// v21.0 is removed on 2027-01-21. Bump this when Meta announces v26.0's sunset.
const GRAPH_VERSION = 'v26.0'
// Only landings that run the consent bar may assert pixel consent. A form on any
// other site (or the platform's own JSON checkout) gets no Meta data stamped.
const CONSENT_ORIGINS = new Set(['https://strony.devince.dev'])

/** The request came from one of our static landings (exact Origin match), so Stripe's back link returns there. */
export function landingOrigin(origin: string | null): string | null {
  return origin && CONSENT_ORIGINS.has(origin) ? origin : null
}
const EVENT_SOURCE_URL = 'https://strony.devince.dev/'
// Stripe metadata values are capped at 500 characters.
const MAX_VALUE = 500
const FBP = /^fb\.\d+\.\d+\.\d+$/
const FBC = /^fb\.\d+\.\d+\.[\w.-]+$/

/** Metadata keys for the Stripe session: empty unless consent came from a consent-bar landing. */
export function metaCheckoutMetadata(input: {
  origin: string | null
  consent: unknown
  fbp: unknown
  fbc: unknown
  userAgent: string | null
}): Record<string, string> {
  if (!input.origin || !CONSENT_ORIGINS.has(input.origin)) return {}
  if (input.consent !== '1') return {}
  const out: Record<string, string> = { metaConsent: '1' }
  if (typeof input.fbp === 'string' && input.fbp.length <= 120 && FBP.test(input.fbp)) out.metaFbp = input.fbp
  if (typeof input.fbc === 'string' && input.fbc.length <= MAX_VALUE && FBC.test(input.fbc)) out.metaFbc = input.fbc
  // Meta requires client_user_agent for website events.
  if (input.userAgent) out.metaUa = input.userAgent.slice(0, MAX_VALUE)
  return out
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

/**
 * Best-effort Purchase event. NEVER throws and is bounded by a 3 s timeout: the
 * webhook awaits it after the grant, and a Meta outage must not cost a retry storm.
 * No-op without the consent stamp (and its user agent), without META_PIXEL_ID/META_CAPI_TOKEN, or without an email.
 */
export async function sendMetaPurchase(
  session: Stripe.Checkout.Session,
  email: string | undefined,
  contentIds: string[],
): Promise<void> {
  const md = session.metadata ?? {}
  const pixelId = process.env.META_PIXEL_ID
  const token = process.env.META_CAPI_TOKEN
  // No user agent: Meta rejects a website event without client_user_agent, so do not send one.
  if (md.metaConsent !== '1' || !md.metaUa || !pixelId || !token || !email) return
  try {
    const testCode = process.env.META_CAPI_TEST_CODE
    const body = {
      data: [
        {
          event_name: 'Purchase',
          event_time: Math.floor(Date.now() / 1000),
          // Stable per order: a re-sent event is deduplicated by Meta.
          event_id: session.id,
          action_source: 'website',
          event_source_url: EVENT_SOURCE_URL,
          user_data: {
            em: [sha256(email.trim().toLowerCase())],
            ...(md.metaFbp ? { fbp: md.metaFbp } : {}),
            ...(md.metaFbc ? { fbc: md.metaFbc } : {}),
            client_user_agent: md.metaUa,
          },
          custom_data: {
            currency: (session.currency ?? 'pln').toUpperCase(),
            value: (session.amount_total ?? 0) / 100,
            content_ids: contentIds,
            content_type: 'product',
          },
        },
      ],
      ...(testCode ? { test_event_code: testCode } : {}),
      // In the body, not the URL, so the token never lands in a logged request line.
      access_token: token,
    }
    const res = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(pixelId)}/events`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(3000),
      },
    )
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300)
      console.error(`[meta capi] Purchase for ${session.id} rejected: HTTP ${res.status} ${detail}`)
    }
  } catch (err) {
    console.error(`[meta capi] Purchase for ${session.id} failed (grant unaffected):`, err)
  }
}
