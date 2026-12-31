import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { getPayload } from 'payload'
import configPromise from '@payload-config'
import { buildLineItem } from '@/utilities/checkoutLineItem'
import { notifyEvent } from '@/utilities/notify'
import { isProgramPurchasable } from '@/utilities/programPurchasable'
import { allowedBumpSlug, bumpPriceCents } from '@/utilities/orderBump'
import { landingOrigin, metaCheckoutMetadata } from '@/utilities/metaCapi'
import { utmLabels } from '@/utilities/orderSource'
import { clientIp, createRateLimiter, ipKey } from '@/utilities/rateLimit'

// Lazy-init: constructing Stripe at module scope throws if STRIPE_SECRET_KEY is
// unset, which would crash Next.js's build-time "collect page data" step. Defer
// it to the first request so the module loads without keys present.
// apiVersion intentionally omitted — the SDK defaults to the account's pinned
// API version, which is correct for checkout (we only create sessions and read
// back `url` + `id`, both stable). Pinning a literal version here would just
// risk drift against the dashboard.
let stripeClient: Stripe | null = null
function getStripe(): Stripe {
  if (!stripeClient) stripeClient = new Stripe(process.env.STRIPE_SECRET_KEY as string)
  return stripeClient
}

// Each accepted request opens a Stripe session and pings Discord. Far above what a buyer needs.
const perIp = createRateLimiter({ max: 20, windowMs: 10 * 60_000 })

const COURSES_URL = () => process.env.NEXT_PUBLIC_COURSES_URL ?? 'https://courses.devince.dev'

export async function POST(req: NextRequest) {
  if (!perIp.check(ipKey(clientIp(req.headers))))
    return NextResponse.json({ error: 'too many requests' }, { status: 429 })
  let slug: unknown
  let consent: unknown
  let locale: unknown
  let newsletter: unknown
  let bumpSlug: unknown
  // The visit's UTM values, for the orders ledger only (see orderSource.ts).
  let utm: Partial<Record<string, unknown>> = {}
  // Meta pixel consent + cookies, posted only by a landing's form (see metaCapi.ts).
  let meta: { consent: unknown; fbp: unknown; fbc: unknown } = { consent: undefined, fbp: undefined, fbc: undefined }
  // Two entry shapes, one legal gate:
  //  - JSON: the platform's own checkout buttons (fetch → { url } response).
  //  - form POST: external landings (e.g. stronaw5dni.pl) submit a plain HTML
  //    <form> with a required consent checkbox — a top-level navigation, so no
  //    CORS involved; the response is a 303 redirect straight into Stripe.
  //    Checkbox convention: present ("on"/"true") == ticked.
  const isFormPost = (req.headers.get('content-type') ?? '').includes(
    'application/x-www-form-urlencoded',
  )
  try {
    if (isFormPost) {
      const form = await req.formData()
      slug = form.get('slug')
      const c = form.get('consent')
      consent = c === 'on' || c === 'true' ? true : c
      locale = form.get('locale')
      newsletter = form.get('newsletter') === 'on' ? true : undefined
      bumpSlug = form.get('bumpSlug')
      meta = { consent: form.get('metaConsent'), fbp: form.get('fbp'), fbc: form.get('fbc') }
      utm = Object.fromEntries(form)
    } else {
      const body = await req.json()
      ;({ slug, consent, locale, newsletter, bumpSlug } = body)
      utm = body
    }
  } catch {
    return NextResponse.json({ error: 'invalid body' }, { status: 400 })
  }
  if (typeof slug !== 'string' || !slug) return NextResponse.json({ error: 'invalid body' }, { status: 400 })
  // Drives only the language of the confirmation email — not a trust boundary,
  // so a bad value harmlessly falls back to 'pl'.
  const emailLocale = locale === 'en' ? 'en' : 'pl'
  const home = `${COURSES_URL()}${emailLocale === 'en' ? '/en' : ''}`

  // Art. 38 pkt 13 ustawy o prawach konsumenta: course access is supplied
  // immediately, so the buyer must give express prior consent to begin delivery
  // AND acknowledge losing the right of withdrawal. The checkout UI gates the
  // button on a separate checkbox, but THIS server-side check is the actual
  // legal gate — a scripted request without consent must never reach Stripe.
  if (consent !== true) {
    return NextResponse.json({ error: 'consent required' }, { status: 400 })
  }
  // Server-stamped, never trusting a client-supplied time. This is the moment
  // consent was recorded; it flows to the grant + the durable-medium email.
  const withdrawalConsentAt = new Date().toISOString()

  const payload = await getPayload({ config: configPromise })
  // overrideAccess: false + no user => only published programs are findable.
  const found = await payload.find({
    collection: 'program',
    where: { slug: { equals: slug } },
    limit: 1,
    depth: 0,
    overrideAccess: false,
  })
  const program = found.docs[0]
  if (!program) return NextResponse.json({ error: 'not found' }, { status: 404 })
  // Only paid, open programs with a way to price the line item are purchasable
  // (a Stripe Price ID, or a numeric priceCents + currency for price_data).
  // A closed edition (salesClosed) is refused here, not just hidden in the UI.
  if (!isProgramPurchasable(program)) {
    return NextResponse.json({ error: 'not purchasable' }, { status: 400 })
  }

  // A logged-in buyer: an owner goes to the course instead of paying again, everyone else
  // pays under the account's e-mail, so the course cannot land on another one (a typo in
  // Stripe's field). An admin is left out, to be able to try a purchase with any e-mail.
  const { user } = await payload.auth({ headers: req.headers })
  const buyer = user && !user.roles?.includes('admin') ? user : null
  const owned = new Set((buyer?.purchases ?? []).map((p) => String(typeof p === 'object' && p ? p.id : p)))
  if (owned.has(String(program.id))) {
    const url = `${home}/${program.slug}`
    return isFormPost ? NextResponse.redirect(url, 303) : NextResponse.json({ url })
  }

  // Order bump: an optional second line item, only the pair listed in orderBump.ts,
  // priced from the DB. Both prices must be inline (priceCents) so the expected
  // total below covers both, and the bump must take the same consent as the main
  // program: the session records one consent stamp for the whole order. A bump that
  // cannot be sold right now drops out with an alert and the main course still
  // sells: Stripe's page shows exactly what is paid.
  const inlineMain = typeof program.priceCents === 'number' && !program.stripePriceId
  let bump: typeof program | null = null
  const bumpOk = allowedBumpSlug(slug, bumpSlug)
  if (bumpOk) {
    const b = (
      await payload.find({
        collection: 'program',
        where: { slug: { equals: bumpOk } },
        limit: 1,
        depth: 0,
        overrideAccess: false,
      })
    ).docs[0]
    if (b && owned.has(String(b.id))) {
      // Already theirs: sell the main course alone.
    } else if (
      b &&
      inlineMain &&
      isProgramPurchasable(b) &&
      typeof b.priceCents === 'number' &&
      bumpPriceCents(slug) !== null &&
      !b.stripePriceId &&
      (b.currency ?? 'pln') === (program.currency ?? 'pln') &&
      (b.checkoutConsentMode ?? 'digital-content') === (program.checkoutConsentMode ?? 'digital-content')
    ) {
      bump = b
    } else {
      await notifyEvent('bump_dropped', { surface: 'courses', item: `${slug} + ${bumpOk}` })
    }
  } else if (typeof bumpSlug === 'string' && bumpSlug) {
    console.warn(`[courses checkout] ignored bumpSlug ${JSON.stringify(bumpSlug.slice(0, 80))} for ${slug}`)
  }
  // The exact amount this route priced, for the webhook's verifyAmount (same as the
  // apps checkout). Stamped on every inline-priced session, so a later price change
  // cannot refuse the grant of a session opened at the old price.
  // The bump is priced by the pair in orderBump.ts, not by the bump program's own (stand-alone) price.
  const bumpCents = bump ? (bumpPriceCents(slug) as number) : 0
  const expectedCents = inlineMain ? (program.priceCents as number) + bumpCents : null
  // A buyer who came from a landing goes back to its order form, not to the platform page without the bump.
  // The source goes back with them, so an order finished on the second try keeps it.
  const landing = landingOrigin(req.headers.get('origin'))
  const source = utmLabels(utm)
  const back = Object.keys(source).length ? `?${new URLSearchParams(source)}` : ''

  const session = await getStripe().checkout.sessions.create({
    mode: 'payment',
    ...(buyer ? { customer_email: buyer.email } : {}),
    line_items: [
      buildLineItem({
        title: program.title,
        // Program's priceCents/currency are nullable in the schema, but the
        // guard above proved we either have a stripePriceId (these are then
        // ignored) or a numeric priceCents — so the `?? 0`/`?? 'pln'` fallbacks
        // are never the load-bearing path.
        priceCents: program.priceCents ?? 0,
        currency: program.currency ?? 'pln',
        stripePriceId: program.stripePriceId,
      }),
      ...(bump
        ? [
            buildLineItem({
              title: bump.title,
              priceCents: bumpCents,
              currency: bump.currency ?? 'pln',
            }),
          ]
        : []),
    ],
    metadata: {
      // The webhook's course branch keys on `programId` to grant access.
      programId: String(program.id),
      // Audit marker visible in the Stripe dashboard. NOT re-validated at
      // fulfillment — the *ConsentAt timestamp is the load-bearing field (its
      // presence == consent given). Kept because Stripe is itself a durable
      // record of the transaction + the consent moment.
      //
      // terms-only programs (reservations): the buyer accepted ONLY the terms —
      // recording a withdrawal waiver they never gave would be a false legal
      // record, so we stamp termsConsent* instead; the durable-medium email
      // then correctly omits the Art. 38 confirmation (keys on withdrawalConsentAt).
      ...(program.checkoutConsentMode === 'terms-only'
        ? { termsConsent: 'true', termsConsentAt: withdrawalConsentAt }
        : { withdrawalConsent: 'true', withdrawalConsentAt }),
      locale: emailLocale,
      // Newsletter opt-in (separate from the Art. 38 consent above, never gates
      // the purchase, never affects price). Stamped only when the buyer ticked
      // the box; the webhook reads it post-grant to fire a Brevo double opt-in.
      ...(newsletter === true ? { newsletter: 'true' } : {}),
      ...(expectedCents !== null
        ? { expectedCents: String(expectedCents), expectedCurrency: program.currency ?? 'pln' }
        : {}),
      // The webhook grants this program too; its price is inside expectedCents.
      ...(bump ? { bumpProgramId: String(bump.id), bumpSlug: bump.slug } : {}),
      ...source,
      // Empty unless the buyer consented to the pixel on a consent-bar landing.
      ...metaCheckoutMetadata({
        origin: req.headers.get('origin'),
        ...meta,
        userAgent: req.headers.get('user-agent'),
      }),
    },
    success_url: `${home}/success`,
    cancel_url: landing ? `${landing}/${back}#zamow` : `${home}/${program.slug}`,
    // Lets a buyer enter a promotion code created in the Stripe dashboard
    // (e.g. a time-boxed code handed out on a free live lesson). Stripe applies
    // it to the line item above; the webhook still records the amount paid.
    // Off for landing traffic: no codes are handed out there, and an empty
    // "Dodaj kod" field right under the total sends buyers hunting for one.
    allow_promotion_codes: !landing,
    // The account's public name belongs to another product; course buyers see the brand they bought from.
    branding_settings: { display_name: 'Devince' },
    // Repeats the landing's guarantee next to Stripe's pay button (its terms: strony.devince.dev/regulamin.html).
    ...(program.slug === 'strona-bez-ai-slopu'
      ? { custom_text: { submit: { message: '60 dni na zwrot całej kwoty jednym mailem.' } } }
      : {}),
  })

  // Observability: server-side checkout_start ping. Best-effort — notifyEvent
  // never throws, so this cannot change the response or block the redirect.
  await notifyEvent('checkout_start', {
    surface: 'courses',
    slug,
    item: bump ? `${program.title} + ${bump.title}` : program.title,
    amount: expectedCents ?? (typeof program.priceCents === 'number' ? program.priceCents : undefined),
    currency: program.currency ?? 'pln',
  })

  // Form flow: the buyer's browser is mid-navigation — take them straight to
  // Stripe. 303 forces the follow-up to be a GET (correct after a POST).
  if (isFormPost && session.url) {
    return NextResponse.redirect(session.url, 303)
  }
  return NextResponse.json({ url: session.url })
}

export const dynamic = 'force-dynamic'
