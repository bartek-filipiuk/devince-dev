import type { Payload } from 'payload'
import { createDownloadToken } from './downloadToken'

const GRANT_TTL_MS = 7 * 24 * 60 * 60 * 1000
const GRANT_MAX_USES = 20

/**
 * `download-grants.product` is a relationship to `products`, whose ids are
 * numeric — Payload rejects a numeric STRING with "The following field is
 * invalid: Product". Callers reach us with either type: the Stripe webhook
 * carries ids as metadata strings, and `confirmClaim` forwards `claim.itemId`,
 * which `signClaim` stores as `String(item.id)`.
 *
 * Normalizing HERE (rather than in each caller) is deliberate: this module owns
 * both writes of that field, so one guard covers every path, including future
 * ones. Non-numeric ids pass through untouched, so a non-serial id scheme keeps
 * working.
 */
function toRelationId(id: number | string): number | string {
  const n = Number(id)
  return Number.isNaN(n) ? id : n
}

/**
 * Create a bare DownloadGrant (token + 7-day expiry + use limit) for a product
 * and return the token. Shared by the paid path (fulfillAppPurchase, which wraps
 * this with stripeSessionId idempotency) and the FREE lead-magnet confirm route
 * (where single-use is enforced upstream by the claim-grants unique index, so no
 * stripeSessionId is needed). Throws if DOWNLOAD_TOKEN_SECRET is unset.
 */
export async function createDownloadGrant(
  payload: Payload,
  args: {
    productId: number | string
    email: string
    stripeSessionId?: string
    withdrawalConsentAt?: string
  },
): Promise<string> {
  const secret = process.env.DOWNLOAD_TOKEN_SECRET
  if (!secret) throw new Error('DOWNLOAD_TOKEN_SECRET is not set')
  const token = createDownloadToken(secret)
  await payload.create({
    collection: 'download-grants',
    data: {
      token,
      product: toRelationId(args.productId),
      email: args.email,
      expiresAt: new Date(Date.now() + GRANT_TTL_MS).toISOString(),
      maxUses: GRANT_MAX_USES,
      uses: 0,
      stripeSessionId: args.stripeSessionId,
      withdrawalConsentAt: args.withdrawalConsentAt,
    } as never,
    overrideAccess: true,
  })
  return token
}

/**
 * Account-less fulfillment for app purchases: create one DownloadGrant per
 * Checkout Session. Idempotent — re-delivered webhooks for the same session
 * find the existing grant and do nothing.
 */
export async function fulfillAppPurchase(
  payload: Payload,
  args: {
    productId: number | string
    email: string
    sessionId: string
    // ISO timestamp of the buyer's Art. 38 pkt 13 consent, captured at checkout
    // and carried in the Stripe session metadata. Stored on the grant so the
    // download email (durable medium) can confirm it. Undefined for legacy
    // sessions created before the consent gate existed.
    withdrawalConsentAt?: string
    // Purchase record for the sales panel (admin). From the Stripe session:
    // tier = chosen license name (metadata.tier; absent for single-price
    // products), amountPaid = amount_total (minor units), currency = session
    // currency. All optional — a missing value just leaves the column blank.
    tier?: string
    amountPaid?: number
    currency?: string
  },
): Promise<{ created: boolean; token?: string }> {
  const existing = await payload.find({
    collection: 'download-grants',
    where: { stripeSessionId: { equals: args.sessionId } },
    limit: 1,
    overrideAccess: true,
  })
  if (existing.docs.length) return { created: false }

  const secret = process.env.DOWNLOAD_TOKEN_SECRET
  if (!secret) throw new Error('DOWNLOAD_TOKEN_SECRET is not set')

  const token = createDownloadToken(secret)
  try {
    await payload.create({
      collection: 'download-grants',
      data: {
        token,
        product: toRelationId(args.productId),
        email: args.email,
        tier: args.tier,
        amountPaid: args.amountPaid,
        currency: args.currency,
        expiresAt: new Date(Date.now() + GRANT_TTL_MS).toISOString(),
        maxUses: GRANT_MAX_USES,
        uses: 0,
        stripeSessionId: args.sessionId,
        withdrawalConsentAt: args.withdrawalConsentAt,
      } as never,
      overrideAccess: true,
    })
  } catch (err) {
    // Check whether a concurrent delivery already created the grant (unique
    // constraint violation). If so, treat as idempotent; otherwise rethrow.
    const race = await payload.find({
      collection: 'download-grants',
      where: { stripeSessionId: { equals: args.sessionId } },
      limit: 1,
      overrideAccess: true,
    })
    if (race.docs.length) return { created: false }
    throw err
  }
  return { created: true, token }
}
