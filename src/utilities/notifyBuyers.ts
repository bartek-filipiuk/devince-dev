import type { Payload } from 'payload'
import { createDownloadGrant } from './appsFulfillment'
import { sendProductUpdateEmail } from './brevo'
import { errorReason } from './errorReason'
import { isRefunded } from './orders'

/**
 * Shared "notify past buyers of a product with a fresh re-download link" logic,
 * used by BOTH the external API route (Bearer token) and the admin-panel endpoint
 * (logged-in admin). A fresh grant points at the product, so /download/<token>
 * streams its CURRENT files — buyers get the new version. Service communication
 * for version/security updates (roadmap Apps-C).
 */

/** Everybody who has the product, without those who got all their money for it back. */
async function buyerEmails(payload: Payload, productId: number | string, slug: string | undefined): Promise<string[]> {
  const all = { limit: 5000, depth: 0, overrideAccess: true } as const
  const grants = await payload.find({ collection: 'download-grants', where: { product: { equals: productId } }, ...all })
  const orders = await payload.find({
    collection: 'orders',
    where: { and: [{ surface: { equals: 'apps' } }, { item: { equals: slug ?? '' } }] },
    ...all,
  })
  const emails = (docs: Array<{ email?: string | null }>) =>
    new Set(docs.map((doc) => (doc.email ?? '').trim().toLowerCase()).filter(Boolean))
  const kept = emails(orders.docs.filter((order) => !isRefunded(order)))
  const refunded = emails(orders.docs.filter(isRefunded))
  return [...emails(grants.docs)].filter((email) => kept.has(email) || !refunded.has(email))
}

const productOf = (payload: Payload, id: number | string) =>
  payload.findByID({ collection: 'products', id, depth: 0, overrideAccess: true })

/** How many unique buyers would be notified (for an admin preview). */
export async function countProductBuyers(
  payload: Payload,
  productId: number | string,
): Promise<number> {
  return (await buyerEmails(payload, productId, (await productOf(payload, productId)).slug)).length
}

export interface NotifyResult {
  buyers: number
  notified: number
  failed: number
}

export async function notifyProductBuyers(
  payload: Payload,
  productId: number | string,
  opts?: { note?: string },
): Promise<NotifyResult> {
  const { title, slug } = await productOf(payload, productId)
  const productTitle = title ?? 'Twój produkt'
  const emails = await buyerEmails(payload, productId, slug)

  const base = process.env.NEXT_PUBLIC_APPS_URL ?? 'https://apps.devince.dev'

  // Per-buyer work, isolated so one failure never aborts the run: fresh grant →
  // send the update email → record the send outcome on the grant.
  const notifyOne = async (email: string): Promise<'sent' | 'failed'> => {
    try {
      const token = await createDownloadGrant(payload, { productId, email })
      let emailMessageId: string | null = null
      let emailStatus: 'sent' | 'failed' = 'failed'
      try {
        emailMessageId = await sendProductUpdateEmail({
          to: email,
          link: `${base}/download/${token}`,
          productTitle,
          note: opts?.note,
        })
        emailStatus = 'sent'
      } catch {
        emailStatus = 'failed'
      }
      try {
        await payload.update({
          collection: 'download-grants',
          where: { token: { equals: token } },
          data: { emailStatus, emailSentAt: new Date().toISOString(), emailMessageId } as never,
          overrideAccess: true,
        })
      } catch {
        // best-effort tracking write
      }
      return emailStatus
    } catch (err) {
      console.error(`[notifyBuyers] no download link for a buyer of product ${productId}:`, errorReason(err))
      return 'failed'
    }
  }

  // Bounded concurrency: process buyers in parallel chunks rather than one-by-one.
  // The Brevo HTTP transactional API (api.brevo.com/v3/smtp/email) is rate-limited,
  // so ~15 in flight is comfortably within limits and ~15x faster than sequential
  // — keeps the admin "Notify" request well under timeout for tens/low-hundreds of
  // buyers. (For thousands, move to a background job — see Apps-C notes.)
  const CONCURRENCY = 15
  let notified = 0
  let failed = 0
  for (let i = 0; i < emails.length; i += CONCURRENCY) {
    const chunk = emails.slice(i, i + CONCURRENCY)
    const results = await Promise.allSettled(chunk.map(notifyOne))
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value === 'sent') notified++
      else failed++
    }
  }

  return { buyers: emails.length, notified, failed }
}
