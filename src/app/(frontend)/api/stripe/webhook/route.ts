import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { getPayload } from 'payload'
import configPromise from '@payload-config'
import { accountEmail, findOrCreateCustomer } from '@/utilities/customers'
import { addProgramToPurchases } from '@/utilities/purchases'
import { sendCourseAccessEmail, sendDownloadLinkEmail, sendSellerSaleNotification } from '@/utilities/brevo'
import { fulfillAppPurchase } from '@/utilities/appsFulfillment'
import { onboardingFor } from '@/utilities/purchaseOnboarding'
import { markOrderRefunded, paidItems, recordOrder } from '@/utilities/orders'
import { orderSource } from '@/utilities/orderSource'
import { notifyEvent } from '@/utilities/notify'
import { sendMetaPurchase } from '@/utilities/metaCapi'

// Lazy-init: constructing Stripe at module scope throws if STRIPE_SECRET_KEY is
// unset, which would crash Next.js's build-time "collect page data" step. Defer
// it to the first request so the module loads without keys present.
// apiVersion intentionally omitted — the SDK defaults to the account's pinned
// API version, which is correct for fulfillment (we only read `metadata` and
// `customer_details`, both stable). Pinning a literal version here would just
// risk drift against the dashboard.
let stripeClient: Stripe | null = null
function getStripe(): Stripe {
  if (!stripeClient) {
    stripeClient = new Stripe(process.env.STRIPE_SECRET_KEY as string)
  }
  return stripeClient
}

/**
 * Fix 2 — amount/currency reconciliation (MONEY-CRITICAL).
 *
 * Given a paid Checkout Session and the Payload item (program/product) it claims
 * to be for, decide whether the buyer actually paid (at least) the item's REAL
 * price in the right currency. The expected amount is derived from the item, in
 * order of trust:
 *   1. `item.stripePriceId`          → retrieve the Stripe Price → expected = unit_amount, currency = price.currency
 *      (first, because the checkout charges it even when a priceCents is set too)
 *   2. else `item.priceCents` (number) → expected = priceCents, currency = item.currency ?? 'pln'
 *   3. else                       → cannot verify → REFUSE (return false)
 *
 * The gate is `amount_total != null && amount_total + discount >= expected && currency matches`.
 * `discount` is `total_details.amount_discount`: what Stripe itself took off for a
 * promotion code (the courses checkout sets allow_promotion_codes; codes such as
 * LEKCJA are created by the owner in the Stripe dashboard). It arrives in the
 * signature-verified event, so a buyer cannot inflate it, and a code only exists
 * if the owner made it. Without it, a buyer who used a valid code paid and was
 * refused access.
 * `>=` (not `===`) so a FULLER payment — e.g. Stripe-added tax/VAT, or a tip —
 * never false-rejects a legitimate buyer. Underpayment / currency substitution /
 * an unverifiable price all return false.
 *
 * On refusal: emits a `payment_mismatch` security alert (Discord + structured
 * log via notifyEvent) AND a console.error, then returns false so the caller
 * skips the grant. A failed lookup is not a refusal: it throws, POST answers 500
 * and Stripe sends the event again.
 */
/** The amount + currency the checkout route stamped into the session, when it did. */
function stampedExpected(session: Stripe.Checkout.Session): { cents: number; currency: string } | null {
  const cents = Number(session.metadata?.expectedCents)
  const currency = session.metadata?.expectedCurrency
  return Number.isFinite(cents) && cents > 0 && typeof currency === 'string' && currency
    ? { cents, currency }
    : null
}

/**
 * A delivery that comes late (Stripe retries for days after our error) shows the session as it was when it
 * was paid. The owner may have refunded it since, and its refund event found nothing to take back.
 */
async function isRefundedByNow(event: Stripe.Event, session: Stripe.Checkout.Session): Promise<boolean> {
  const paymentIntent = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id
  const late = Date.now() / 1000 - event.created > 60
  if (!late || !paymentIntent) return false
  const { latest_charge } = await getStripe().paymentIntents.retrieve(paymentIntent, { expand: ['latest_charge'] })
  return typeof latest_charge === 'object' && latest_charge?.refunded === true
}

async function verifyAmount(
  session: Stripe.Checkout.Session,
  item: { priceCents?: unknown; currency?: unknown; stripePriceId?: unknown } | null,
  itemLabel: string,
  email: string,
): Promise<boolean> {
  const refuse = async (reason: string, expected?: number, expectedCurrency?: string) => {
    console.error(
      `[stripe webhook] PAYMENT MISMATCH — refusing grant (${itemLabel}, session ${session.id}): ${reason}; ` +
        `paid ${session.amount_total} ${session.currency}, expected ${expected ?? '??'} ${expectedCurrency ?? '??'}`,
    )
    await notifyEvent('payment_mismatch', {
      item: itemLabel,
      paid: session.amount_total ?? undefined,
      expected,
      currency: expectedCurrency ?? session.currency ?? 'pln',
      orderId: session.id,
      email,
    })
    return false
  }

  if (!item) {
    return await refuse('item not found (lookup failed)')
  }

  let expected: number | null = null
  let expectedCurrency: string | null = null

  // Prefer the server-stamped metadata values (set by /api/apps/checkout for
  // both single-price and tiered products). These are authoritative because
  // they capture the EXACT amount the checkout route chose — including tier
  // prices (the root `priceCents` is 0 for tiered products, so falling through
  // to `item.priceCents` would make this gate a no-op for every tier purchase).
  // Falls back to the item fields for back-compat with old sessions (pre-stamp)
  // and Payment Links that don't go through our checkout route.
  const stamped = stampedExpected(session)
  if (stamped) {
    expected = stamped.cents
    expectedCurrency = stamped.currency
  } else if (typeof item.stripePriceId === 'string' && item.stripePriceId) {
    // unit_amount is in minor units and matches amount_total's unit.
    const price = await getStripe().prices.retrieve(item.stripePriceId)
    expected = price.unit_amount ?? null
    expectedCurrency = price.currency ?? null
  } else if (typeof item.priceCents === 'number') {
    expected = item.priceCents
    expectedCurrency = typeof item.currency === 'string' ? item.currency : 'pln'
  }

  if (expected == null || expectedCurrency == null) {
    // No priceCents AND no usable stripePriceId → we cannot know the real
    // price, so we cannot prove the buyer paid it. Refuse + alert.
    return await refuse('no priceCents and no resolvable stripePriceId — cannot verify')
  }

  // Nothing is sold for 0: a price of 0 is a mistake in the panel, and any payment would pass it.
  if (expected <= 0) return await refuse('the price is not above 0', expected, expectedCurrency)

  const paid = session.amount_total
  // Promotion-code discount applied by Stripe (0 when no code was used). Only a
  // positive number counts: a string would turn `paid + discount` into string
  // concatenation and wave an underpayment through.
  const rawDiscount = session.total_details?.amount_discount
  const discount = typeof rawDiscount === 'number' && rawDiscount > 0 ? rawDiscount : 0
  const paidCurrency = session.currency?.toLowerCase()
  const currencyOk = paidCurrency === expectedCurrency.toLowerCase()
  // `>=` is intentional: a fuller payment (tax/VAT/tip) must NOT false-reject.
  const amountOk = typeof paid === 'number' && paid + discount >= expected

  if (!amountOk || !currencyOk) {
    const reason = !currencyOk
      ? `currency mismatch (paid ${paidCurrency}, expected ${expectedCurrency})`
      : `underpayment (paid ${paid} + discount ${discount}, expected >= ${expected})`
    return await refuse(reason, expected, expectedCurrency)
  }
  return true
}

export async function POST(req: NextRequest) {
  const stripe = getStripe()
  const sig = req.headers.get('stripe-signature') ?? ''
  // RAW body — required for signature verification. Next.js App Router route
  // handlers do NOT pre-parse the body, so `req.text()` is the unparsed payload.
  // Never JSON.parse before constructEvent — that breaks signature verification.
  const raw = await req.text()

  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(raw, sig, process.env.STRIPE_WEBHOOK_SECRET as string)
  } catch {
    // Bad/missing signature or malformed payload — reject. This is the trust
    // boundary for the whole webhook: nothing below runs without a valid sig.
    return NextResponse.json({ error: 'invalid signature' }, { status: 400 })
  }

  try {
    return await processEvent(event)
  } catch (err) {
    // Somebody may have paid and got nothing. Tell the owner, and answer 500 so that Stripe sends the
    // event again. One ping per attempt on purpose: they stop when the event goes through.
    console.error(`[stripe webhook] event ${event.id} (${event.type}) failed; Stripe will retry:`, err)
    await notifyEvent('fulfillment_failed', {
      item: event.type,
      orderId: (event.data.object as { id?: string }).id,
      eventId: event.id,
    })
    return NextResponse.json({ error: 'processing failed' }, { status: 500 })
  }
}

/** Everything after the signature check. A throw means "not done": POST alerts and Stripe retries. */
async function processEvent(event: Stripe.Event): Promise<NextResponse> {
  const payload = await getPayload({ config: configPromise })

  // Idempotency: if we've already recorded this event id, do nothing.
  // The hard guard is the `unique` index on `stripe-events.eventId` (the row is
  // written at the very end). A duplicate delivered concurrently could in theory
  // double-process before that row exists, but the unique index still prevents a
  // second stored row and Stripe retries are spaced out — acceptable for v1.
  const dup = await payload.find({
    collection: 'stripe-events',
    where: { eventId: { equals: event.id } },
    limit: 1,
    overrideAccess: true, // trusted webhook, no user session — see security note
  })
  if (dup.docs.length) return NextResponse.json({ received: true, duplicate: true })

  // Fulfillment runs for BOTH the synchronous completion AND the asynchronous
  // settlement of a delayed-notification payment method:
  //   • checkout.session.completed — card/instant: arrives `paid` → fulfill now.
  //     Async (Przelewy24/BLIK/bank transfer): arrives `unpaid`/`processing`, so
  //     the payment_status gate below skips it, and Stripe later re-fires…
  //   • checkout.session.async_payment_succeeded — the async money settled →
  //     arrives `paid`. Same object shape (Checkout.Session) + same metadata, so
  //     it flows through the IDENTICAL fulfillment below (no duplicated logic).
  // The two events carry distinct ids, each recorded once in `stripe-events`; the
  // fulfillment side-effects are themselves idempotent (a download-grant is unique
  // per session; course purchases dedupe by programId), so even an unexpected
  // double-fire cannot double-grant.
  if (
    event.type === 'checkout.session.completed' ||
    event.type === 'checkout.session.async_payment_succeeded'
  ) {
    const session = event.data.object as Stripe.Checkout.Session
    const email = session.customer_details?.email ?? session.customer_email ?? undefined

    // ── Fix 1: payment_status gate (MONEY-CRITICAL) ─────────────────────────
    // Require `paid` before ANY fulfillment branch runs. `completed` fires even
    // when the money has NOT settled (async P24/BLIK in `processing`/`unpaid`) —
    // granting on those = free access. The async success path re-enters here
    // already `paid`, so the SAME gate admits it.
    // `no_payment_required` = a promotion code took off the whole price. It is let
    // through to verifyAmount, which counts only Stripe's own discount, so a
    // session that is free for any other reason is still refused, with an alert.
    const settled = session.payment_status === 'paid' || session.payment_status === 'no_payment_required'
    const refundedMeanwhile = settled && (await isRefundedByNow(event, session))
    if (refundedMeanwhile)
      await notifyEvent('needs_attention', {
        item: 'zamówienie zwrócone, zanim nadano dostęp: dostępu nie nadaję',
        orderId: session.id,
        email,
      })
    const paymentOk = settled && !refundedMeanwhile
    if (!settled) {
      console.warn(
        JSON.stringify({
          event: 'fulfillment_skipped_unpaid',
          reason: 'payment_status not paid',
          paymentStatus: session.payment_status ?? null,
          session: session.id,
          email: email ?? null,
        }),
      )
    }
    // The Stripe Payment Link / Price MUST set `metadata.programId` = the Payload
    // program id. Without it we cannot map the purchase to a course and grant
    // access — fulfillment is skipped (event is still recorded as processed).
    const programIdRaw = session.metadata?.programId
    // For app (digital download) purchases, `metadata.productId` is set by
    // /api/apps/checkout. Takes a different fulfillment path from courses.
    const productIdRaw = session.metadata?.productId

    if (email && programIdRaw && paymentOk) {
      // Program ids are NUMBERS in this project (Postgres). Coerce the string
      // from Stripe metadata to a number so it matches/stores against Payload's
      // numeric ids; fall back to the raw string only if it isn't numeric.
      const programId = Number.isNaN(Number(programIdRaw)) ? programIdRaw : Number(programIdRaw)

      // ── Fix 2: amount/currency reconciliation (MONEY-CRITICAL) ────────────
      // Load the program by the metadata id and verify the buyer actually paid
      // (at least) its real price in the right currency BEFORE granting. Without
      // this, a cheap/mis-keyed session (or one pointed at the wrong programId)
      // grants the expensive course. We use the SAME program doc later for the
      // post-purchase redirect slug, so capture it here.
      type PriceDoc = {
        slug?: string
        title?: string
        priceCents?: unknown
        currency?: unknown
        stripePriceId?: unknown
      }
      // A deleted program is null and refused with an alert; a database error
      // throws, so that Stripe retries instead of the buyer losing the course.
      const programDoc = (await payload.findByID({
        collection: 'program',
        id: programId,
        depth: 0,
        overrideAccess: true,
        disableErrors: true,
      })) as unknown as PriceDoc | null

      const reconciled = await verifyAmount(session, programDoc, `program ${programIdRaw}`, email)
      // On mismatch verifyAmount already logged + alerted; skip the grant (clean
      // no-op — the stripe-events row + 200 still happen below).
      if (reconciled) {
      // Order bump bought in the same session (stamped by /api/courses/checkout).
      // Granted only when verifyAmount checked the stamped total (stampedExpected):
      // then the bump's price was inside it; otherwise the check covered the main
      // price alone. Looked up BEFORE the grant so a deleted bump (null via
      // disableErrors) cannot throw inside the update and cost the main course.
      // A DB error still throws: 500, Stripe retries, the grant is idempotent.
      const bumpIdRaw = session.metadata?.bumpProgramId
      type BumpDoc = { id: number | string; slug?: string; title?: string }
      let bumpDoc: BumpDoc | null = null
      if (bumpIdRaw && stampedExpected(session)) {
        bumpDoc = (await payload.findByID({
          collection: 'program',
          id: Number.isNaN(Number(bumpIdRaw)) ? bumpIdRaw : Number(bumpIdRaw),
          depth: 0,
          overrideAccess: true,
          disableErrors: true,
        })) as unknown as BumpDoc | null
      }
      if (bumpIdRaw && !bumpDoc) {
        await notifyEvent('bump_dropped', {
          item: `bump ${bumpIdRaw} opłacony, ale NIE nadany (nadaj ręcznie)`,
          orderId: session.id,
          email,
        })
      }
      const { user, isNew } = await findOrCreateCustomer(payload, email)
      const alreadyOwned = (user.purchases ?? []).some(
        (p) => String(typeof p === 'object' && p ? p.id : p) === String(programId),
      )

      // Normalize + dedupe (idempotent against re-delivery of the same purchase).
      // The grant is the critical, idempotent side effect — do it first.
      // Main + bump in ONE update: there is no state with only one of them granted.
      let purchases = addProgramToPurchases(user.purchases as never, programId as never)
      if (bumpDoc) purchases = addProgramToPurchases(purchases as never, bumpDoc.id as never)
      await payload.update({
        collection: 'users',
        id: user.id,
        data: { purchases } as never,
        overrideAccess: true,
      })

      // Tryb kohortowy: przypisz do najbliższej kohorty (idempotentne — unikalny
      // indeks łapie re-delivery). Best-effort: brak kohorty nie blokuje grantu.
      const { assignToCohortIfCohortProgram } = await import('@/utilities/cohortAssign')
      const cohortResult = await assignToCohortIfCohortProgram(payload, user.id, programId as number).catch(
        () => 'error' as const,
      )
      // Without a cohort the buyer sees no lesson: somebody has to assign one.
      if (cohortResult === 'no-cohort' || cohortResult === 'error')
        await notifyEvent('needs_attention', {
          item: `program ${programIdRaw}: kupujący bez kohorty (${cohortResult}), przypisz ręcznie`,
          orderId: session.id,
          email,
        })

      // Ledger row (never throws, own transaction). false = this session was
      // already recorded (re-delivery / second checkout event): the grant above
      // is idempotent, but the pings and emails below must not repeat.
      const orderItem = bumpDoc ? `${programDoc?.slug}+${bumpDoc.slug}` : programDoc?.slug
      const fresh = await recordOrder(payload, {
        stripeSessionId: session.id,
        surface: 'courses',
        item: orderItem,
        title: programDoc?.title,
        email,
        amountPaid: session.amount_total ?? undefined,
        currency: session.currency ?? undefined,
        ...orderSource(session.metadata),
      })
      if (fresh) {
        // Bought while logged out (e.g. on a landing), so the checkout could not tell.
        if (alreadyOwned)
          await notifyEvent('needs_attention', {
            item: `${programDoc?.slug}: kupione drugi raz na to samo konto, zaproponuj zwrot (dostęp zostanie)`,
            orderId: session.id,
            email,
          })
        // Observability: the grant above is durable — fire the sales-pulse ping.
        // Best-effort (notifyEvent never throws); placed AFTER the grant so a
        // failing log/Discord POST can never break or roll back access.
        await notifyEvent('purchase', {
          surface: 'courses',
          item: `program ${programIdRaw}${bumpDoc ? ` + bump ${bumpDoc.id}` : ''}`,
          amount: session.amount_total ?? undefined,
          currency: session.currency ?? 'pln',
          orderId: session.id,
          email,
        })
        // Seller "you made a sale" email (best-effort, never throws).
        await sendSellerSaleNotification({
          surface: 'courses',
          item: orderItem ?? `program ${programIdRaw}`,
          amountCents: session.amount_total ?? undefined,
          currency: session.currency ?? undefined,
          buyerEmail: email,
          todo: onboardingFor(programDoc?.slug).sellerTodo,
        })

        // Newsletter opt-in (Part A): if the buyer ticked the newsletter box at
        // checkout (metadata.newsletter==='true'), trigger Brevo's native double
        // opt-in to add them to the list. Placed AFTER the durable grant + sales
        // ping, exactly like notifyEvent: brevoDoubleOptin is best-effort and never
        // throws, so it can never block, roll back, or break course access. No-ops
        // entirely when BREVO_DOI_TEMPLATE_ID is unset (ships dark).
        if (session.metadata?.newsletter === 'true') {
          const { brevoDoubleOptin } = await import('@/utilities/brevoContacts')
          await brevoDoubleOptin({
            email,
            listId: Number(process.env.BREVO_LIST_ID),
            templateId: process.env.BREVO_DOI_TEMPLATE_ID,
            redirectionUrl: process.env.NEXT_PUBLIC_COURSES_URL ?? 'https://courses.devince.dev',
            attributes: { SOURCE: 'purchase', PRODUCT: programDoc?.slug ?? String(programId), SURFACE: 'courses' },
          })
        }

        // Art. 38 pkt 13 consent timestamp, server-stamped at checkout creation by
        // /api/courses/checkout. Absent for sessions created outside our flow (e.g.
        // a hand-made Stripe Payment Link) — the email then omits the confirmation.
        const withdrawalConsentAt = session.metadata?.withdrawalConsentAt || undefined
        // terms-only (reservation) checkouts stamp termsConsentAt INSTEAD of a
        // withdrawal waiver — a valid consent record, not a missing one.
        const termsConsentAt = session.metadata?.termsConsentAt || undefined
        // The legal gate lives at /api/courses/checkout (consent !== true → 400), so
        // every course session WE create carries one of the stamps. A session
        // reaching here without either was created outside our flow — flag it: that
        // purchase has NO durable-medium consent record (mirror the apps branch warning).
        if (!withdrawalConsentAt && !termsConsentAt) {
          console.warn(
            `[stripe webhook] course purchase (program ${programIdRaw}, session ${session.id}) has no consent stamp (withdrawalConsentAt/termsConsentAt) — created outside /api/courses/checkout; no consent recorded`,
          )
        }

        // Email delivery is best-effort and MUST NOT cause a Stripe retry storm or
        // duplicate emails. If Brevo (or token generation) fails, log and CONTINUE
        // so the event is still marked processed below. The access grant already
        // succeeded; the customer can also recover access via /forgot-password.
        try {
          // Resolve the program slug for the post-purchase redirect so the buyer
          // lands on their course right after setting a password. Reuse the
          // program doc already loaded above for price verification (no second
          // fetch). Best-effort: a missing slug must not block the access mail —
          // the grant already succeeded.
          let next: string | undefined
          const slug = programDoc?.slug
          if (slug) next = `/${slug}`

          // Generate a password-reset token WITHOUT sending Payload's own email
          // (we deliver the access link via Brevo). In Payload 3.67,
          // forgotPassword({ disableEmail: true }) returns the raw token string,
          // which is stored verbatim in `resetPasswordToken` and accepted as-is by
          // POST /api/users/reset-password (the /set-password page) — verified
          // against the installed Payload source.
          const token = (await payload.forgotPassword({
            collection: 'users',
            data: { email },
            disableEmail: true,
          })) as unknown as string

          await sendCourseAccessEmail({
            to: email,
            token,
            isNew,
            programId: String(programId),
            next,
            withdrawalConsentAt,
            program: { slug: programDoc?.slug, title: programDoc?.title },
            bump: bumpDoc ? { title: bumpDoc.title } : undefined,
          })
        } catch (err) {
          console.error(
            `[stripe webhook] access email failed for ${email} (program ${programId}); grant succeeded, continuing:`,
            err,
          )
          // Observability: grant is OK, only the durable-medium email failed —
          // ping so the owner can recover delivery manually. Best-effort.
          await notifyEvent('email_failed', { kind: 'set-password', orderId: session.id, email })
        }

        // Meta Conversions API Purchase: only when the buyer consented on the landing
        // (metaConsent stamp). Inside `fresh` so a re-delivery never re-sends it;
        // last, because it is the least important side effect. Never throws.
        await sendMetaPurchase(
          session,
          email,
          [programDoc?.slug, bumpDoc?.slug].filter((s): s is string => !!s),
        )
      } else {
        // Already in the ledger: grant re-applied, notifications skipped. If the
        // buyer says no email arrived, resend the access link by hand.
        console.warn(`[stripe webhook] session ${session.id} already recorded; skipped purchase emails/pings`)
      } // end if (fresh)
      } // end if (reconciled)
    }

    // App (digital download) fulfillment — only runs when productId is set and
    // programId is absent (programId wins if both present, matching the course
    // branch above; that would indicate a misconfigured Stripe session).
    if (email && productIdRaw && !programIdRaw && paymentOk) {
      const productId = Number.isNaN(Number(productIdRaw)) ? productIdRaw : Number(productIdRaw)

      // ── Fix 2: amount/currency reconciliation (MONEY-CRITICAL) ────────────
      // Same as the course branch: load the product by the metadata id and
      // verify the buyer paid (at least) its real price in the right currency
      // BEFORE creating the download grant. A cheap/mis-keyed session must not
      // unlock an expensive download. We re-fetch the full product for the email
      // title below; this lookup is depth:0 and just for verification.
      const productDoc = (await payload.findByID({
        collection: 'products',
        id: productId,
        depth: 0,
        overrideAccess: true,
        disableErrors: true, // deleted = refused with an alert; a database error throws
      })) as unknown as {
        slug?: string
        priceCents?: unknown
        currency?: unknown
        stripePriceId?: unknown
      } | null

      const appReconciled = await verifyAmount(
        session,
        productDoc,
        `product ${productIdRaw}`,
        email,
      )
      // On mismatch verifyAmount already logged + alerted; skip the grant.
      if (appReconciled) {
      // Art. 38 pkt 13 consent timestamp, server-stamped at checkout creation.
      // Absent for legacy sessions predating the consent gate — fulfillment
      // stores undefined and the email omits the confirmation line.
      const withdrawalConsentAt = session.metadata?.withdrawalConsentAt || undefined
      // The legal gate lives at /api/apps/checkout (consent !== true → 400), so
      // every session WE create carries this. A download session reaching here
      // without it was created outside our flow (e.g. hand-made in the Stripe
      // dashboard) — flag it: that purchase has NO durable-medium consent record.
      if (!withdrawalConsentAt) {
        console.warn(
          `[stripe webhook] app purchase (product ${productIdRaw}, session ${session.id}) has no withdrawalConsentAt — created outside /api/apps/checkout; no Art. 38 pkt 13 consent recorded`,
        )
      }
      const result = await fulfillAppPurchase(payload, {
        productId,
        email,
        sessionId: session.id,
        withdrawalConsentAt,
        // Purchase record for the sales panel (which license, how much, currency).
        tier: typeof session.metadata?.tier === 'string' ? session.metadata.tier : undefined,
        amountPaid: session.amount_total ?? undefined,
        currency: session.currency ?? undefined,
      })
      await recordOrder(payload, {
        stripeSessionId: session.id,
        surface: 'apps',
        item: productDoc?.slug,
        email,
        amountPaid: session.amount_total ?? undefined,
        currency: session.currency ?? undefined,
        ...orderSource(session.metadata),
      })
      // Observability: the download grant is durable once fulfillAppPurchase
      // returns. Fire the sales-pulse ping AFTER it (best-effort, never throws).
      // `created` distinguishes a fresh sale from an idempotent re-delivery.
      if (result.created) {
        await notifyEvent('purchase', {
          surface: 'apps',
          item: `product ${productIdRaw}`,
          amount: session.amount_total ?? undefined,
          currency: session.currency ?? 'pln',
          orderId: session.id,
          email,
        })
        // Seller "you made a sale" email (best-effort, never throws). Gated on
        // `created` like the pulse ping above, so a re-delivered webhook does not
        // re-notify. Mirrors the buyer's download email but goes to the owner.
        await sendSellerSaleNotification({
          surface: 'apps',
          item: productDoc?.slug ?? `product ${productIdRaw}`,
          tier: typeof session.metadata?.tier === 'string' ? session.metadata.tier : undefined,
          amountCents: session.amount_total ?? undefined,
          currency: session.currency ?? undefined,
          buyerEmail: email,
        })
        // Newsletter opt-in (Part A): if the buyer ticked the newsletter box,
        // fire Brevo's double opt-in to add them to the list. Placed AFTER the
        // durable grant + sales ping (gated on `created`, mirroring those), and
        // brevoDoubleOptin is best-effort/never-throws — so it can never block,
        // roll back, or break the download grant. No-ops when the DOI template
        // env is unset (ships dark).
        if (session.metadata?.newsletter === 'true') {
          const { brevoDoubleOptin } = await import('@/utilities/brevoContacts')
          await brevoDoubleOptin({
            email,
            listId: Number(process.env.BREVO_LIST_ID),
            templateId: process.env.BREVO_DOI_TEMPLATE_ID,
            redirectionUrl: process.env.NEXT_PUBLIC_APPS_URL ?? 'https://apps.devince.dev',
            attributes: { SOURCE: 'purchase', PRODUCT: productDoc?.slug ?? String(productId), SURFACE: 'apps' },
          })
        }
      }
      if (result.created && result.token) {
        // Best-effort email, same policy as course access mails: a Brevo failure
        // must NOT fail the webhook — the grant exists; admin can resend.
        let emailMessageId: string | null = null
        let emailStatus = 'failed'
        try {
          const product = await payload.findByID({
            collection: 'products',
            id: productId,
            depth: 0,
            overrideAccess: true,
          })
          const base = process.env.NEXT_PUBLIC_APPS_URL ?? 'https://apps.devince.dev'
          const emailLocale = session.metadata?.locale === 'en' ? 'en' : 'pl'
          emailMessageId = await sendDownloadLinkEmail({
            to: email,
            link: `${base}/download/${result.token}`,
            productTitle: (product as { title?: string } | null)?.title ?? 'Twój zakup',
            locale: emailLocale,
            withdrawalConsentAt,
          })
          emailStatus = 'sent'
        } catch (err) {
          console.error(
            `[stripe webhook] download email failed for ${email} (product ${productId}); grant exists, continuing:`,
            err,
          )
          // Observability: grant exists, only the download-link email failed.
          await notifyEvent('email_failed', { kind: 'download', orderId: session.id, email })
        }
        // Record the send outcome on the grant so the admin can verify delivery in
        // Payload (advanced later to delivered/opened/bounced by the Brevo event
        // webhook). Best-effort — a tracking-write failure must NOT break the webhook.
        try {
          const g = await payload.find({
            collection: 'download-grants',
            where: { token: { equals: result.token } },
            limit: 1,
            overrideAccess: true,
          })
          const grant = g.docs[0] as { id: number | string } | undefined
          if (grant) {
            await payload.update({
              collection: 'download-grants',
              id: grant.id,
              data: { emailStatus, emailSentAt: new Date().toISOString(), emailMessageId } as never,
              overrideAccess: true,
            })
          }
        } catch (trackErr) {
          console.error(
            `[stripe webhook] email-tracking update failed (session ${session.id}); continuing:`,
            trackErr,
          )
        }
      }
      } // end if (appReconciled)
    }

    // NDQS quest-course bridge — only runs when ndqsCourseId is set and NEITHER
    // programId NOR productId is present (mutually exclusive with the course and
    // app branches above). Best-effort, same policy as those: a failure is logged,
    // the stripe-events row + 200 still happen below — never throw, never retry.
    //
    // Fix 2 NOTE: there is NO Payload price to reconcile against here — the NDQS
    // amount is fixed on the OWNER'S Stripe Payment Link (an external, trusted
    // price), and the session carries no programId/productId we could look up. So
    // we gate on `paid` ONLY (Fix 1): a paid session is sufficient to enroll.
    const ndqsCourseId = session.metadata?.ndqsCourseId
    if (email && ndqsCourseId && !programIdRaw && !productIdRaw && paymentOk && session.payment_status === 'paid') {
      const { enrollNdqsByEmail } = await import('@/utilities/ndqsEnroll')
      const r = await enrollNdqsByEmail({ email, courseId: ndqsCourseId })
      if (!r.ok) {
        console.error(
          `[stripe webhook] NDQS enroll failed (course ${ndqsCourseId}, ${email}) status=${r.status}; event recorded, recover by re-POSTing enroll-by-email`,
        )
        // Observability: the enroll (grant) did NOT succeed — surface it as a
        // failed delivery so the owner recovers it manually. Best-effort.
        await notifyEvent('email_failed', { kind: 'ndqs-enroll', orderId: session.id, email })
      } else {
        // Enroll succeeded → the NDQS access grant is durable. Sales-pulse ping.
        await recordOrder(payload, {
          stripeSessionId: session.id,
          surface: 'ndqs',
          item: `course ${ndqsCourseId}`,
          email,
          amountPaid: session.amount_total ?? undefined,
          currency: session.currency ?? undefined,
        })
        await notifyEvent('purchase', {
          surface: 'ndqs',
          item: `course ${ndqsCourseId}`,
          amount: session.amount_total ?? undefined,
          currency: session.currency ?? 'pln',
          orderId: session.id,
          email,
        })
      }
    }
  }

  // ── Async payment failed (Przelewy24 / BLIK / bank transfer) ────────────────
  // The buyer started a delayed-notification payment that ultimately did NOT
  // settle. Its `completed` event arrived `unpaid` and was skipped by the gate
  // above, so NO grant was ever created — there is nothing to revoke. Record +
  // alert only, so the owner sees the abandoned attempt. Best-effort + never
  // throws, same policy as the fulfillment branches; the stripe-events row + 200
  // still happen below.
  if (event.type === 'checkout.session.async_payment_failed') {
    const session = event.data.object as Stripe.Checkout.Session
    const email = session.customer_details?.email ?? session.customer_email ?? undefined
    const itemLabel = session.metadata?.productId
      ? `product ${session.metadata.productId}`
      : session.metadata?.programId
        ? `program ${session.metadata.programId}`
        : session.metadata?.ndqsCourseId
          ? `course ${session.metadata.ndqsCourseId}`
          : 'unknown'
    console.warn(
      JSON.stringify({
        event: 'async_payment_failed',
        item: itemLabel,
        session: session.id,
        email: email ?? null,
      }),
    )
    await notifyEvent('payment_failed', { item: itemLabel, orderId: session.id, email })
  }

  // Refund → access revocation. A `charge.refunded` event does NOT carry the
  // original Checkout Session metadata, so we walk back: charge.payment_intent →
  // find the Session for that PaymentIntent → read its metadata + buyer email.
  // We revoke ALL three purchase kinds (Fix 3): NDQS enrollment, course access
  // (programId removed from user.purchases) and app downloads (download-grants
  // expired). Every step is idempotent and an error throws: POST alerts and
  // Stripe retries, instead of the access staying silently.
  if (event.type === 'charge.refunded') {
    const charge = event.data.object as Stripe.Charge
    const paymentIntent =
      typeof charge.payment_intent === 'string'
        ? charge.payment_intent
        : (charge.payment_intent?.id ?? undefined)
    const session = paymentIntent
      ? (await getStripe().checkout.sessions.list({ payment_intent: paymentIntent, limit: 1 })).data[0]
      : undefined
    if (session) {
      const { ndqsCourseId, programId: programIdRaw, bumpProgramId: bumpIdRaw, productId: productIdRaw } =
        session.metadata ?? {}
      const email = session.customer_details?.email ?? session.customer_email ?? undefined
      const attention = (item: string) => notifyEvent('needs_attention', { item, orderId: session.id, email })

      await markOrderRefunded(payload, session.id, charge.amount_refunded)

      // A PARTIAL refund (e.g. the sprint price returned on an audit order) keeps
      // access: revoke only when the whole charge is refunded.
      const fullRefund = charge.refunded === true
      if (!fullRefund) {
        await notifyEvent('refund', {
          item: `częściowy zwrot ${(charge.amount_refunded / 100).toFixed(2)} ${charge.currency.toUpperCase()}, dostęp zostaje`,
          orderId: session.id,
          email,
        })
      }

      // ── 1) NDQS revoke ──────────────────────────────────────────────────
      if (fullRefund && ndqsCourseId && email) {
        const { revokeNdqsByEmail } = await import('@/utilities/ndqsRevoke')
        const r = await revokeNdqsByEmail({ email, courseId: ndqsCourseId })
        if (r.ok) await notifyEvent('refund', { item: `course ${ndqsCourseId}`, orderId: session.id, email })
        else await attention(`zwrot: nie udało się odebrać kursu NDQS ${ndqsCourseId} (status ${r.status})`)
      }

      // ── 2) Course revoke: main program and the bump bought with it, except
      // what another, not refunded order paid for (a course bought twice).
      if (fullRefund && programIdRaw && email) {
        const asId = (raw: string) => (Number.isNaN(Number(raw)) ? raw : Number(raw))
        const user = (
          await payload.find({
            collection: 'users',
            where: { email: { equals: accountEmail(email) } },
            limit: 1,
            overrideAccess: true,
          })
        ).docs[0]
        if (!user) {
          await attention(`zwrot za program ${programIdRaw}: nie ma konta z tym e-mailem, odbierz dostęp ręcznie`)
        } else {
          const paidElsewhere = await paidItems(payload, 'courses', email, session.id)
          const revoked: Array<string | number> = []
          for (const id of [programIdRaw, ...(bumpIdRaw ? [bumpIdRaw] : [])].map(asId)) {
            const slug = paidElsewhere.size
              ? (await payload.findByID({ collection: 'program', id, depth: 0, overrideAccess: true, disableErrors: true }))?.slug
              : undefined
            if (slug && paidElsewhere.has(slug)) await attention(`zwrot za ${slug}: dostęp zostaje, opłacony też w innym zamówieniu`)
            else revoked.push(id)
          }
          const ids = (user.purchases ?? []).map((p) => (typeof p === 'object' && p ? p.id : p))
          // Compare by string so a numeric id and its string form both match.
          const next = ids.filter((id) => !revoked.some((gone) => String(gone) === String(id)))
          if (next.length !== ids.length) {
            await payload.update({
              collection: 'users',
              id: user.id,
              data: { purchases: next } as never,
              overrideAccess: true,
            })
            await notifyEvent('refund', { item: `program ${revoked.join(' + bump ')}`, orderId: session.id, email })
          }
          // Tryb kohortowy: brak membershipu to no-op. Poza gate'em na zmianę
          // purchases, żeby re-delivered refund też domknął sprzątanie.
          if (revoked.includes(asId(programIdRaw))) {
            const { removeCohortMembership } = await import('@/utilities/cohortAssign')
            await removeCohortMembership(payload, user.id, asId(programIdRaw) as number)
          }
        }
      }

      // ── 3) App revoke: every link this buyer has to the product, also the ones
      // from "new version" mails; only this order's link when another order paid
      // for it. We EXPIRE rather than delete, so the refund leaves a trail.
      if (fullRefund && productIdRaw) {
        const productId = Number.isNaN(Number(productIdRaw)) ? productIdRaw : Number(productIdRaw)
        const slug = (
          await payload.findByID({ collection: 'products', id: productId, depth: 0, overrideAccess: true, disableErrors: true })
        )?.slug
        const keepOthers = !email || (!!slug && (await paidItems(payload, 'apps', email, session.id)).has(slug))
        const { docs: grants } = await payload.find({
          collection: 'download-grants',
          where: {
            or: [
              { stripeSessionId: { equals: session.id } },
              ...(keepOthers
                ? []
                : [{ and: [{ product: { equals: productId } }, { email: { in: [email, accountEmail(email)] } }] }]),
            ],
          },
          limit: 200,
          depth: 0,
          overrideAccess: true,
        })
        for (const grant of grants)
          await payload.update({
            collection: 'download-grants',
            id: grant.id,
            // 1s in the past → the download route's expiry check rejects it.
            data: { expiresAt: new Date(Date.now() - 1000).toISOString() } as never,
            overrideAccess: true,
          })
        if (grants.length) await notifyEvent('refund', { item: `product ${productIdRaw}`, orderId: session.id, email })
      }
    }
  }

  // Record the event last so the unique-indexed row is the durable idempotency marker.
  await payload.create({
    collection: 'stripe-events',
    data: { eventId: event.id, type: event.type } as never,
    overrideAccess: true,
  })
  return NextResponse.json({ received: true })
}

// Webhook must run on every request (raw body, no caching).
export const dynamic = 'force-dynamic'
