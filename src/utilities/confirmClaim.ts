import type { Payload } from 'payload'
import { verifyClaim, type ClaimPayload } from './claimToken'
import { createDownloadGrant } from './appsFulfillment'
import { grantCourseAccess } from './courseFulfillment'
import { sendCourseAccessEmail, sendDownloadLinkEmail } from './brevo'
import { errorReason } from './errorReason'
import { notifyEvent } from './notify'

/**
 * confirmClaim — the GRANT step of the lead-magnet flow (free access).
 *
 * This is where a signed claim token is REDEEMED for real access. It is the
 * enforcement point of the security model:
 *
 *  1. AUTHENTICITY: `verifyClaim` must succeed. An invalid / forged / garbage /
 *     wrong-secret token returns `{status:'invalid'}` and grants NOTHING. This
 *     is the ONLY thing standing between an HTTP GET to /claim/confirmed and a
 *     free download/enrolment — there is no other authorization.
 *
 *  2. SINGLE-USE: BEFORE any grant we try-create a `claim-grants` row whose
 *     `token` column is UNIQUE-indexed. The FIRST confirm wins the create; any
 *     replay of the same token hits the unique constraint, we catch it, and
 *     return `{status:'used'}` WITHOUT granting again. The marker is written
 *     first so two clicks at once cannot grant twice. A grant that fails takes
 *     its marker back: the link must not be spent on nothing.
 *
 *  3. GRANT per kind, reusing the SAME durable code paths as paid fulfillment:
 *       - app    → createDownloadGrant (DownloadGrant) + sendDownloadLinkEmail
 *       - course → grantCourseAccess (user + purchases + reset token) + set-password mail
 *     Email is BEST-EFFORT: the grant is durable first; a Brevo failure is
 *     swallowed and we still report `granted` (the user can recover via the
 *     download link / forgot-password). NEVER throws an email error out.
 */
export type ConfirmResult =
  | { status: 'invalid' }
  | { status: 'used' }
  // A technical error: nothing was granted and the same link works again.
  | { status: 'failed' }
  | { status: 'granted'; kind: 'app' | 'course' }

export async function confirmClaim(
  payload: Payload,
  grant: string | undefined | null,
  locale: 'pl' | 'en' = 'pl',
): Promise<ConfirmResult> {
  // 1) AUTHENTICITY — no valid token, no grant. verifyClaim never throws.
  if (typeof grant !== 'string' || !grant) return { status: 'invalid' }
  const claim = verifyClaim(grant)
  if (!claim) return { status: 'invalid' }

  // 2) SINGLE-USE — try-create the marker FIRST. A unique-violation == replay.
  const byToken = { token: { equals: grant } }
  try {
    await payload.create({
      collection: 'claim-grants',
      data: {
        token: grant,
        kind: claim.kind,
        itemId: claim.itemId,
        email: claim.email,
        claimedAt: new Date().toISOString(),
      } as never,
      overrideAccess: true,
    })
  } catch (err) {
    // Never grant here. "Used" only when the marker is really there; any other error
    // leaves the link good for another click.
    const { docs } = await payload
      .find({ collection: 'claim-grants', where: byToken, limit: 1, depth: 0, overrideAccess: true })
      .catch(() => ({ docs: [] }))
    if (docs.length) return { status: 'used' }
    console.error('[confirmClaim] could not write the marker, nothing granted:', errorReason(err))
    return { status: 'failed' }
  }

  // 3) GRANT. If it fails, the marker goes, so that the same link works again.
  try {
    return await grantClaim(payload, claim, locale)
  } catch (err) {
    console.error(`[confirmClaim] grant failed (${claim.kind} ${claim.itemId}), the link stays valid:`, errorReason(err))
    await payload
      .delete({ collection: 'claim-grants', where: byToken, overrideAccess: true })
      .catch((e) => console.error('[confirmClaim] could not release the link:', errorReason(e)))
    await notifyEvent('fulfillment_failed', { item: `darmowy dostęp: ${claim.kind} ${claim.itemId}`, email: claim.email })
    return { status: 'failed' }
  }
}

/** Throws only when the access itself could not be given; its e-mail is best effort. */
async function grantClaim(payload: Payload, claim: ClaimPayload, locale: 'pl' | 'en'): Promise<ConfirmResult> {
  if (claim.kind === 'app') {
    const productId = claim.itemId
    const token = await createDownloadGrant(payload, { productId, email: claim.email })
    // Best-effort email — the grant above is durable.
    try {
      const product = (await payload.findByID({
        collection: 'products',
        id: Number.isNaN(Number(productId)) ? productId : Number(productId),
        depth: 0,
        overrideAccess: true,
      })) as { title?: string } | null
      const base = process.env.NEXT_PUBLIC_APPS_URL ?? 'https://apps.devince.dev'
      await sendDownloadLinkEmail({
        to: claim.email,
        link: `${base}/download/${token}`,
        productTitle: product?.title ?? 'Twój plik',
        locale,
      })
    } catch (err) {
      console.error(
        `[confirmClaim] download email failed for ${claim.email} (product ${productId}); grant exists, continuing:`,
        err,
      )
    }
    return { status: 'granted', kind: 'app' }
  }

  // course
  const programId = claim.itemId
  const { token, isNew } = await grantCourseAccess(payload, { programId, email: claim.email })
  // Best-effort email — the purchases grant above is durable.
  try {
    let next: string | undefined
    let program: { slug?: string; title?: string } | undefined
    try {
      const doc = (await payload.findByID({
        collection: 'program',
        id: Number.isNaN(Number(programId)) ? programId : Number(programId),
        depth: 0,
        overrideAccess: true,
      })) as { slug?: string; title?: string } | null
      if (doc?.slug) next = `/${doc.slug}`
      program = doc ?? undefined
    } catch {
      /* slug is a nicety; a missing one must not block the access mail */
    }
    await sendCourseAccessEmail({
      to: claim.email,
      token,
      isNew,
      programId: String(programId),
      next,
      program,
    })
  } catch (err) {
    console.error(
      `[confirmClaim] course access email failed for ${claim.email} (program ${programId}); grant exists, continuing:`,
      err,
    )
  }
  return { status: 'granted', kind: 'course' }
}
