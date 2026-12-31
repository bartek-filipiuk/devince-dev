/**
 * Tests for POST /api/stripe/webhook — the MONEY-CRITICAL fulfillment webhook.
 *
 * Security focus (the three fixes under test):
 *   1. payment_status gate — an `unpaid` completed session must NOT grant.
 *   2. amount/currency reconciliation — a session paying LESS than the item's
 *      real price (or in the wrong currency) must NOT grant and must alert.
 *   3. refund revocation — a `charge.refunded` for a course/app purchase must
 *      walk back to the session and revoke the course (purchases) / app (grant).
 *
 * Harness notes (mirrors api/courses/checkout/checkout.test.ts):
 * - The route calls `getPayload({ config })` then Local-API methods. We mock the
 *   `payload` module so `getPayload` resolves a stub whose `find/create/update/
 *   delete/findByID/forgotPassword` are spies we drive per-test.
 * - The route constructs `new Stripe(...)` lazily and uses
 *   `webhooks.constructEvent`, `prices.retrieve`, `checkout.sessions.list`. We
 *   mock the `stripe` default export to a class exposing shared spies. The
 *   `constructEvent` spy returns whatever event we stage (signature verification
 *   is the trust boundary; we bypass it by returning a pre-built event).
 * - The fulfillment side effects (Brevo, apps grant, NDQS enroll/revoke,
 *   notifyEvent) are mocked so we assert ONLY the grant/skip decision + alerts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { createHash } from 'node:crypto'

// ── stripe mock (hoisted) ───────────────────────────────────────────────────

const constructEvent = vi.fn()
const pricesRetrieve = vi.fn()
const sessionsList = vi.fn()

vi.mock('stripe', () => {
  class StripeMock {
    webhooks = { constructEvent }
    prices = { retrieve: pricesRetrieve }
    checkout = { sessions: { list: sessionsList } }
    constructor(_key?: string) {}
  }
  return { default: StripeMock }
})

// ── payload mock (hoisted) ──────────────────────────────────────────────────

const find = vi.fn()
const create = vi.fn()
const update = vi.fn()
const del = vi.fn()
const findByID = vi.fn()
const forgotPassword = vi.fn()

const payloadStub = {
  find,
  create,
  update,
  delete: del,
  findByID,
  forgotPassword,
}

vi.mock('payload', () => ({
  getPayload: vi.fn(async () => payloadStub),
}))

vi.mock('@payload-config', () => ({ default: Promise.resolve({}) }))

// ── side-effect mocks (we don't exercise real Brevo / NDQS / notify) ─────────

const notifyEvent = vi.fn(async () => {})
vi.mock('@/utilities/notify', () => ({ notifyEvent }))

const sendCourseAccessEmail = vi.fn(async () => {})
const sendDownloadLinkEmail = vi.fn(async () => {})
const sendSellerSaleNotification = vi.fn(async () => {})
vi.mock('@/utilities/brevo', () => ({
  sendCourseAccessEmail,
  sendDownloadLinkEmail,
  sendSellerSaleNotification,
}))

const fulfillAppPurchase = vi.fn(async () => ({ created: true, token: 'tok_x' }))
vi.mock('@/utilities/appsFulfillment', () => ({ fulfillAppPurchase }))

const enrollNdqsByEmail = vi.fn(async () => ({ ok: true, status: 200 }))
vi.mock('@/utilities/ndqsEnroll', () => ({ enrollNdqsByEmail }))

const revokeNdqsByEmail = vi.fn(async () => ({ ok: true, status: 200 }))
vi.mock('@/utilities/ndqsRevoke', () => ({ revokeNdqsByEmail }))

// addProgramToPurchases is a pure helper — keep the real implementation so the
// purchases array we assert on is the genuine normalized/deduped output.

// ── helpers ─────────────────────────────────────────────────────────────────

function makeReq(): NextRequest {
  return new NextRequest('http://localhost/api/stripe/webhook', {
    method: 'POST',
    headers: { 'stripe-signature': 'sig', 'content-type': 'application/json' },
    body: '{}',
  })
}

/** Stage the next constructEvent call to return this event. */
function stageEvent(event: unknown) {
  constructEvent.mockReturnValueOnce(event)
}

function completedEvent(session: Record<string, unknown>, id = 'evt_1') {
  return { id, type: 'checkout.session.completed', data: { object: session } }
}

function refundedEvent(charge: Record<string, unknown>, id = 'evt_refund_1') {
  // Default: a FULL refund (only full refunds revoke access).
  return {
    id,
    type: 'charge.refunded',
    data: { object: { refunded: true, amount_refunded: 0, currency: 'pln', ...charge } },
  }
}

function asyncSucceededEvent(session: Record<string, unknown>, id = 'evt_async_ok') {
  return { id, type: 'checkout.session.async_payment_succeeded', data: { object: session } }
}

function asyncFailedEvent(session: Record<string, unknown>, id = 'evt_async_fail') {
  return { id, type: 'checkout.session.async_payment_failed', data: { object: session } }
}

const BUYER = 'buyer@example.com'

function courseSession(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'cs_course_1',
    payment_status: 'paid',
    amount_total: 4700,
    currency: 'pln',
    customer_details: { email: BUYER },
    metadata: { programId: '16', withdrawalConsentAt: '2026-06-19T00:00:00Z' },
    ...over,
  }
}

function appsSession(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'cs_app_1',
    payment_status: 'paid',
    amount_total: 4900,
    currency: 'pln',
    customer_details: { email: BUYER },
    metadata: { productId: '7', withdrawalConsentAt: '2026-06-19T00:00:00Z' },
    ...over,
  }
}

/**
 * Drive payload.find by collection. The route calls find on:
 *   - stripe-events (idempotency dedupe — return empty so we proceed)
 *   - users (course branch — return the staged user)
 *   - download-grants (refund branch — return the staged grant)
 */
function setFind(opts: {
  user?: Record<string, unknown> | null
  grant?: Record<string, unknown> | null
  order?: Record<string, unknown> | null
}) {
  find.mockImplementation(async ({ collection }: { collection: string }) => {
    if (collection === 'stripe-events') return { docs: [] }
    if (collection === 'users') return { docs: opts.user ? [opts.user] : [] }
    if (collection === 'download-grants') return { docs: opts.grant ? [opts.grant] : [] }
    if (collection === 'orders') return { docs: opts.order ? [opts.order] : [] }
    return { docs: [] }
  })
}

const PROGRAM_16 = { id: 16, slug: 'kurs', priceCents: 4700, currency: 'pln' }
const PRODUCT_7 = { id: 7, title: 'App', priceCents: 4900, currency: 'pln' }
// The $1 test fixtures the prompt requires to keep working.
const PROGRAM_17 = { id: 17, slug: 'test-course', priceCents: 100, currency: 'pln' }
const PRODUCT_3 = { id: 3, title: 'Test App', priceCents: 100, currency: 'pln' }

function setFindByID(map: Record<string, Record<string, unknown>>) {
  findByID.mockImplementation(async ({ collection, id }: { collection: string; id: unknown }) => {
    const key = `${collection}:${id}`
    return map[key] ?? null
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.STRIPE_SECRET_KEY = 'sk_test_x'
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_x'
  forgotPassword.mockResolvedValue('reset_tok')
  create.mockResolvedValue({ id: 99, email: BUYER })
  update.mockResolvedValue({})
  del.mockResolvedValue({})
  fulfillAppPurchase.mockResolvedValue({ created: true, token: 'tok_x' })
  // Default: no findByID hits unless a test stages them.
  findByID.mockResolvedValue(null)
})

// ── Fix 1: payment_status gate ───────────────────────────────────────────────

describe('Fix 1 — payment_status gate', () => {
  it('does NOT grant a course on an UNPAID completed session', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    setFindByID({ 'program:16': PROGRAM_16 })
    stageEvent(completedEvent(courseSession({ payment_status: 'unpaid' })))

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    // No user grant, no enroll, no app fulfillment.
    expect(update).not.toHaveBeenCalled()
    expect(fulfillAppPurchase).not.toHaveBeenCalled()
    expect(enrollNdqsByEmail).not.toHaveBeenCalled()
    // The event row is still written (clean skip, not an error).
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ collection: 'stripe-events' }),
    )
  })

  it('does NOT fulfill an app on a $0/unpaid completed session', async () => {
    const { POST } = await import('./route')
    setFind({})
    setFindByID({ 'products:7': PRODUCT_7 })
    stageEvent(
      completedEvent(appsSession({ payment_status: 'unpaid', amount_total: 0 })),
    )

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(fulfillAppPurchase).not.toHaveBeenCalled()
  })
})

// ── Fix 2: amount / currency reconciliation ──────────────────────────────────

describe('Fix 2 — amount/currency reconciliation', () => {
  it('does NOT grant when course amount_total < priceCents, and alerts payment_mismatch', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    setFindByID({ 'program:16': PROGRAM_16 })
    stageEvent(completedEvent(courseSession({ amount_total: 100 }))) // paid 1zł for a 47zł course

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(update).not.toHaveBeenCalled()
    expect(notifyEvent).toHaveBeenCalledWith(
      'payment_mismatch',
      expect.objectContaining({ paid: 100, expected: 4700 }),
    )
  })

  it('GRANTS a course when amount_total >= priceCents and currency matches', async () => {
    const { POST } = await import('./route')
    const user = { id: 5, email: BUYER, purchases: [] }
    setFind({ user })
    setFindByID({ 'program:16': PROGRAM_16 })
    stageEvent(completedEvent(courseSession({ amount_total: 4700 })))

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'users',
        id: 5,
        data: expect.objectContaining({ purchases: [16] }),
      }),
    )
    expect(notifyEvent).toHaveBeenCalledWith(
      'purchase',
      expect.objectContaining({ surface: 'courses' }),
    )
  })

  it('GRANTS when amount_total > priceCents (fuller payment, e.g. tax) — uses >=', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    setFindByID({ 'program:16': PROGRAM_16 })
    stageEvent(completedEvent(courseSession({ amount_total: 5000 }))) // 47zł + 3zł tax

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ collection: 'users', id: 5 }),
    )
  })

  // Promotion codes (allow_promotion_codes on the courses checkout, e.g. LEKCJA
  // for the workshop): Stripe lowers amount_total and reports the cut in
  // total_details.amount_discount. The code exists only if the owner created it
  // in the Stripe dashboard, so the discount counts toward the price.
  it('GRANTS a course bought with a Stripe promotion code (amount_total + amount_discount covers the price)', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    setFindByID({ 'program:16': PROGRAM_16 })
    stageEvent(
      completedEvent(
        courseSession({
          amount_total: 3700, // 47 zł course, 10 zł off
          total_details: { amount_discount: 1000, amount_shipping: 0, amount_tax: 0 },
        }),
      ),
    )

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'users',
        id: 5,
        data: expect.objectContaining({ purchases: [16] }),
      }),
    )
    expect(notifyEvent).not.toHaveBeenCalledWith('payment_mismatch', expect.anything())
    // The sales ping reports what the buyer actually paid, not the list price.
    expect(notifyEvent).toHaveBeenCalledWith(
      'purchase',
      expect.objectContaining({ surface: 'courses', amount: 3700 }),
    )
  })

  it('does NOT grant when the Stripe discount does not cover the gap, and alerts', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    setFindByID({ 'program:16': PROGRAM_16 })
    stageEvent(
      completedEvent(
        courseSession({
          amount_total: 100, // 1 zł paid + 10 zł off is still far below 47 zł
          total_details: { amount_discount: 1000, amount_shipping: 0, amount_tax: 0 },
        }),
      ),
    )

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(update).not.toHaveBeenCalled()
    expect(notifyEvent).toHaveBeenCalledWith(
      'payment_mismatch',
      expect.objectContaining({ paid: 100, expected: 4700 }),
    )
  })

  it('does NOT grant on currency mismatch (paid usd for a pln course)', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    setFindByID({ 'program:16': PROGRAM_16 })
    stageEvent(completedEvent(courseSession({ amount_total: 4700, currency: 'usd' })))

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(update).not.toHaveBeenCalled()
    expect(notifyEvent).toHaveBeenCalledWith('payment_mismatch', expect.any(Object))
  })

  it('the $1 test course (program 17, priceCents=100) still fulfills on a $1 payment', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 8, email: BUYER, purchases: [] } })
    setFindByID({ 'program:17': PROGRAM_17 })
    stageEvent(
      completedEvent(
        courseSession({ amount_total: 100, metadata: { programId: '17' } }),
      ),
    )

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ purchases: [17] }) }),
    )
  })

  it('GRANTS an app when amount_total >= priceCents', async () => {
    const { POST } = await import('./route')
    setFind({})
    setFindByID({ 'products:7': PRODUCT_7 })
    stageEvent(completedEvent(appsSession({ amount_total: 4900 })))

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(fulfillAppPurchase).toHaveBeenCalledWith(
      payloadStub,
      expect.objectContaining({ productId: 7, email: BUYER }),
    )
  })

  it('does NOT fulfill an app when amount_total < priceCents, and alerts', async () => {
    const { POST } = await import('./route')
    setFind({})
    setFindByID({ 'products:7': PRODUCT_7 })
    stageEvent(completedEvent(appsSession({ amount_total: 100 }))) // 1zł for a 49zł app

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(fulfillAppPurchase).not.toHaveBeenCalled()
    expect(notifyEvent).toHaveBeenCalledWith(
      'payment_mismatch',
      expect.objectContaining({ paid: 100, expected: 4900 }),
    )
  })

  it('the $1 test app (product 3, priceCents=100) still fulfills on a $1 payment', async () => {
    const { POST } = await import('./route')
    setFind({})
    setFindByID({ 'products:3': PRODUCT_3 })
    stageEvent(
      completedEvent(appsSession({ amount_total: 100, metadata: { productId: '3' } })),
    )

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(fulfillAppPurchase).toHaveBeenCalledWith(
      payloadStub,
      expect.objectContaining({ productId: 3 }),
    )
  })

  it('falls back to the Stripe Price when priceCents is absent (stripePriceId path)', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    setFindByID({ 'program:16': { id: 16, slug: 'kurs', stripePriceId: 'price_abc' } })
    pricesRetrieve.mockResolvedValue({ unit_amount: 4700, currency: 'pln' })
    stageEvent(completedEvent(courseSession({ amount_total: 4700 })))

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(pricesRetrieve).toHaveBeenCalledWith('price_abc')
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ collection: 'users', id: 5 }),
    )
  })

  it('does NOT grant when neither priceCents nor stripePriceId is set (cannot verify)', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    setFindByID({ 'program:16': { id: 16, slug: 'kurs' } }) // no price info
    stageEvent(completedEvent(courseSession({ amount_total: 4700 })))

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(update).not.toHaveBeenCalled()
    expect(notifyEvent).toHaveBeenCalledWith('payment_mismatch', expect.any(Object))
  })

  // ── Hardening: metadata.expectedCents / expectedCurrency path ─────────────
  // Covers the scenario where the checkout route stamps the tier price into the
  // session metadata, and the webhook must use THAT value (not root priceCents).

  it('TIERED: blocks grant when amount_total < expectedCents in metadata (root priceCents=0 would pass)', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    // Root priceCents is 0 (tiered product) — old logic would grant anything ≥ 0.
    setFindByID({ 'products:7': { id: 7, slug: 'my-tiered-app', priceCents: 0, currency: 'usd' } })
    stageEvent(
      completedEvent(
        appsSession({
          amount_total: 100, // paid 1¢ — less than the tier price
          currency: 'usd',
          metadata: {
            productId: '7',
            withdrawalConsentAt: '2026-06-19T00:00:00Z',
            expectedCents: '9900', // Pro tier
            expectedCurrency: 'usd',
          },
        }),
      ),
    )

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    // Must block the grant — expectedCents (9900) > amount_total (100).
    expect(fulfillAppPurchase).not.toHaveBeenCalled()
    expect(notifyEvent).toHaveBeenCalledWith(
      'payment_mismatch',
      expect.objectContaining({ paid: 100, expected: 9900 }),
    )
  })

  it('TIERED: grants when amount_total >= expectedCents in metadata', async () => {
    const { POST } = await import('./route')
    setFind({})
    // Root priceCents is 0 — must use metadata.expectedCents instead.
    setFindByID({ 'products:7': { id: 7, slug: 'my-tiered-app', priceCents: 0, currency: 'usd' } })
    stageEvent(
      completedEvent(
        appsSession({
          amount_total: 9900, // exact Pro tier price
          currency: 'usd',
          metadata: {
            productId: '7',
            withdrawalConsentAt: '2026-06-19T00:00:00Z',
            expectedCents: '9900',
            expectedCurrency: 'usd',
          },
        }),
      ),
    )

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(fulfillAppPurchase).toHaveBeenCalledWith(
      payloadStub,
      expect.objectContaining({ productId: 7, email: BUYER }),
    )
  })

  it('OLD SESSION (no expectedCents): falls back to root priceCents for back-compat', async () => {
    const { POST } = await import('./route')
    setFind({})
    // A session without expectedCents — created before the hardening was deployed.
    setFindByID({ 'products:7': PRODUCT_7 }) // priceCents: 4900, currency: 'pln'
    stageEvent(
      completedEvent(
        appsSession({
          amount_total: 4900,
          currency: 'pln',
          // metadata has NO expectedCents/expectedCurrency — old session shape.
          metadata: { productId: '7', withdrawalConsentAt: '2026-06-19T00:00:00Z' },
        }),
      ),
    )

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    // Must still grant — falls back to root priceCents (4900) and currency ('pln').
    expect(fulfillAppPurchase).toHaveBeenCalledWith(
      payloadStub,
      expect.objectContaining({ productId: 7 }),
    )
  })
})

// ── Fix 3: refund revokes courses + apps ─────────────────────────────────────

describe('Fix 3 — refund revokes courses + apps', () => {
  it('removes a refunded programId from the user purchases', async () => {
    const { POST } = await import('./route')
    const user = { id: 5, email: BUYER, purchases: [16, 22] }
    setFind({ user })
    sessionsList.mockResolvedValue({
      data: [
        {
          id: 'cs_course_1',
          customer_details: { email: BUYER },
          metadata: { programId: '16' },
        },
      ],
    })
    stageEvent(refundedEvent({ payment_intent: 'pi_1' }))

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    // Program 16 removed; 22 retained.
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'users',
        id: 5,
        data: expect.objectContaining({ purchases: [22] }),
      }),
    )
    expect(notifyEvent).toHaveBeenCalledWith('refund', expect.any(Object))
  })

  it('expires/deletes the download-grant for a refunded productId', async () => {
    const { POST } = await import('./route')
    const grant = { id: 77, stripeSessionId: 'cs_app_1', product: 7 }
    setFind({ grant })
    sessionsList.mockResolvedValue({
      data: [
        {
          id: 'cs_app_1',
          customer_details: { email: BUYER },
          metadata: { productId: '7' },
        },
      ],
    })
    stageEvent(refundedEvent({ payment_intent: 'pi_2' }))

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    // Either expired (update with past expiresAt) or deleted — accept both.
    const expired = update.mock.calls.some(
      ([arg]) => arg?.collection === 'download-grants' && arg?.id === 77,
    )
    const deleted = del.mock.calls.some(
      ([arg]) => arg?.collection === 'download-grants' && arg?.id === 77,
    )
    expect(expired || deleted).toBe(true)
  })

  it('still revokes NDQS on refund (existing behavior preserved)', async () => {
    const { POST } = await import('./route')
    setFind({})
    sessionsList.mockResolvedValue({
      data: [
        {
          id: 'cs_ndqs_1',
          customer_details: { email: BUYER },
          metadata: { ndqsCourseId: 'course_x' },
        },
      ],
    })
    stageEvent(refundedEvent({ payment_intent: 'pi_3' }))

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(revokeNdqsByEmail).toHaveBeenCalledWith({
      email: BUYER,
      courseId: 'course_x',
    })
  })
})

// ── NDQS branch: paid gate only, no Payload price ────────────────────────────

describe('NDQS branch — payment_status gate only', () => {
  it('enrolls a paid NDQS session (no amount reconciliation)', async () => {
    const { POST } = await import('./route')
    setFind({})
    stageEvent(
      completedEvent({
        id: 'cs_ndqs_1',
        payment_status: 'paid',
        amount_total: 1, // arbitrary — fixed on the owner's Payment Link, not checked
        currency: 'pln',
        customer_details: { email: BUYER },
        metadata: { ndqsCourseId: 'course_x' },
      }),
    )

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(enrollNdqsByEmail).toHaveBeenCalledWith({
      email: BUYER,
      courseId: 'course_x',
    })
  })

  it('does NOT enroll an unpaid NDQS session', async () => {
    const { POST } = await import('./route')
    setFind({})
    stageEvent(
      completedEvent({
        id: 'cs_ndqs_2',
        payment_status: 'unpaid',
        customer_details: { email: BUYER },
        metadata: { ndqsCourseId: 'course_x' },
      }),
    )

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(enrollNdqsByEmail).not.toHaveBeenCalled()
  })
})

// ── Async payment lifecycle (Przelewy24 / BLIK) ──────────────────────────────
// Delayed-notification methods settle AFTER `checkout.session.completed`. The
// real success arrives as `checkout.session.async_payment_succeeded`; it must
// flow through the SAME fulfillment. A non-settling attempt arrives as
// `checkout.session.async_payment_failed` and must NOT grant.

describe('async payment lifecycle (P24/BLIK)', () => {
  it('fulfills an app on checkout.session.async_payment_succeeded (paid)', async () => {
    const { POST } = await import('./route')
    setFind({})
    setFindByID({ 'products:7': PRODUCT_7 })
    stageEvent(asyncSucceededEvent(appsSession()))

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(fulfillAppPurchase).toHaveBeenCalledOnce()
    expect(fulfillAppPurchase.mock.calls[0][1]).toMatchObject({ productId: 7, sessionId: 'cs_app_1' })
  })

  it('grants a course on checkout.session.async_payment_succeeded (paid)', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    setFindByID({ 'program:16': PROGRAM_16 })
    stageEvent(asyncSucceededEvent(courseSession()))

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    // course grant = users.update with the program added to purchases
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ collection: 'users', data: expect.objectContaining({ purchases: [16] }) }),
    )
  })

  it('does NOT fulfill on checkout.session.async_payment_failed; alerts payment_failed', async () => {
    const { POST } = await import('./route')
    setFind({})
    stageEvent(asyncFailedEvent(appsSession()))

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(fulfillAppPurchase).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
    expect(notifyEvent).toHaveBeenCalledWith(
      'payment_failed',
      expect.objectContaining({ item: 'product 7', email: BUYER }),
    )
  })

  it('full async flow: completed(unpaid) skips, then async_succeeded(paid) fulfills', async () => {
    const { POST } = await import('./route')
    setFind({})
    setFindByID({ 'products:7': PRODUCT_7 })

    // 1) completed arrives unpaid (money not settled) → no grant
    stageEvent(completedEvent(appsSession({ payment_status: 'unpaid' }), 'evt_seq_completed'))
    await POST(makeReq())
    expect(fulfillAppPurchase).not.toHaveBeenCalled()

    // 2) async success (distinct event id) settles → fulfills exactly once
    stageEvent(asyncSucceededEvent(appsSession({ payment_status: 'paid' }), 'evt_seq_async'))
    await POST(makeReq())
    expect(fulfillAppPurchase).toHaveBeenCalledOnce()
  })

  it('records the async_payment_succeeded event for idempotency', async () => {
    const { POST } = await import('./route')
    setFind({})
    setFindByID({ 'products:7': PRODUCT_7 })
    stageEvent(asyncSucceededEvent(appsSession(), 'evt_async_idem'))

    await POST(makeReq())

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'stripe-events',
        data: expect.objectContaining({ eventId: 'evt_async_idem', type: 'checkout.session.async_payment_succeeded' }),
      }),
    )
  })
})

// ── Sales record on the grant (admin panel) ──────────────────────────────────
describe('purchase record passed to fulfillment', () => {
  it('passes tier + amountPaid + currency from the session to fulfillAppPurchase', async () => {
    const { POST } = await import('./route')
    setFind({})
    setFindByID({ 'products:7': PRODUCT_7 })
    stageEvent(
      completedEvent(
        appsSession({
          amount_total: 29900,
          currency: 'pln',
          metadata: { productId: '7', tier: 'Pro', withdrawalConsentAt: '2026-06-19T00:00:00Z' },
        }),
      ),
    )

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(fulfillAppPurchase).toHaveBeenCalledWith(
      payloadStub,
      expect.objectContaining({ productId: 7, tier: 'Pro', amountPaid: 29900, currency: 'pln' }),
    )
  })

  it('omits tier for a single-price (non-tiered) purchase', async () => {
    const { POST } = await import('./route')
    setFind({})
    setFindByID({ 'products:7': PRODUCT_7 })
    // appsSession default metadata has productId but no tier
    stageEvent(completedEvent(appsSession()))

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    const arg = fulfillAppPurchase.mock.calls[0][1]
    expect(arg.tier).toBeUndefined()
    expect(arg.amountPaid).toBe(4900)
    expect(arg.currency).toBe('pln')
  })
})

// ── Seller sale notification (owner email) ───────────────────────────────────
describe('seller sale notification', () => {
  it('emails the seller on a successful app purchase (tier + amount + buyer)', async () => {
    const { POST } = await import('./route')
    setFind({})
    setFindByID({ 'products:7': PRODUCT_7 })
    stageEvent(
      completedEvent(
        appsSession({
          amount_total: 29900,
          currency: 'pln',
          metadata: { productId: '7', tier: 'Pro', withdrawalConsentAt: '2026-06-19T00:00:00Z' },
        }),
      ),
    )

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(sendSellerSaleNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        surface: 'apps',
        tier: 'Pro',
        amountCents: 29900,
        currency: 'pln',
        buyerEmail: BUYER,
      }),
    )
  })

  it('does NOT email the seller on a re-delivered (idempotent) app purchase', async () => {
    const { POST } = await import('./route')
    setFind({})
    setFindByID({ 'products:7': PRODUCT_7 })
    fulfillAppPurchase.mockResolvedValueOnce({ created: false }) // already fulfilled
    stageEvent(completedEvent(appsSession()))

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(sendSellerSaleNotification).not.toHaveBeenCalled()
  })

  it('does NOT email the seller on an UNPAID session', async () => {
    const { POST } = await import('./route')
    setFind({})
    stageEvent(completedEvent(appsSession({ payment_status: 'unpaid' })))

    const res = await POST(makeReq())

    expect(res.status).toBe(200)
    expect(sendSellerSaleNotification).not.toHaveBeenCalled()
  })
})

describe('a first-time buyer', () => {
  it('gets an account with a password nobody knows (Payload refuses one without it), then the course', async () => {
    const { POST } = await import('./route')
    setFindByID({ 'program:16': PROGRAM_16 })
    const passwords: unknown[] = []
    for (const id of ['cs_first', 'cs_second']) {
      create.mockClear()
      setFind({})
      stageEvent(
        completedEvent(
          { id, payment_status: 'paid', amount_total: 4700, currency: 'pln', customer_details: { email: BUYER }, metadata: { programId: '16' } },
          `evt_${id}`,
        ),
      )
      expect((await POST(makeReq())).status).toBe(200)
      passwords.push(create.mock.calls.map(([arg]) => arg).find((arg) => arg.collection === 'users')?.data.password)
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'users', id: 99, data: expect.objectContaining({ purchases: [16] }) }),
      )
    }
    for (const password of passwords) expect(password).toMatch(/^[0-9a-f]{64}$/)
    expect(passwords[0]).not.toBe(passwords[1])
  })
})

describe('an event that cannot be processed', () => {
  it('answers 500 so that Stripe retries, tells the owner, and is not recorded as done', async () => {
    const { POST } = await import('./route')
    setFindByID({ 'program:16': PROGRAM_16 })
    setFind({})
    create.mockRejectedValueOnce(new Error('The following field is invalid: password'))
    stageEvent(completedEvent(courseSession({ id: 'cs_broken' }), 'evt_broken'))
    expect((await POST(makeReq())).status).toBe(500)
    expect(notifyEvent).toHaveBeenCalledTimes(1)
    expect(notifyEvent).toHaveBeenCalledWith(
      'fulfillment_failed',
      expect.objectContaining({ item: 'checkout.session.completed', orderId: 'cs_broken' }),
    )
    expect(create.mock.calls.map(([arg]) => arg.collection)).not.toContain('stripe-events')
  })
})

describe('orders ledger', () => {
  it('a paid course purchase writes one order row with slug, title and amount', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    setFindByID({ 'program:16': { ...PROGRAM_16, title: 'Kurs' } })
    stageEvent(
      completedEvent({
        id: 'cs_new',
        payment_status: 'paid',
        amount_total: 4700,
        currency: 'pln',
        customer_details: { email: BUYER },
        metadata: { programId: '16' },
      }),
    )
    await POST(makeReq())
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'orders',
        data: expect.objectContaining({ stripeSessionId: 'cs_new', item: 'kurs', title: 'Kurs', amountPaid: 4700, surface: 'courses' }),
      }),
    )
    expect(sendCourseAccessEmail).toHaveBeenCalledOnce()
  })

  it('the order keeps the source of the visit; without one, or with a malformed one, it is saved all the same', async () => {
    const { POST } = await import('./route')
    const order = async (id: string, utm: Record<string, string>) => {
      create.mockClear()
      setFind({ user: { id: 5, email: BUYER, purchases: [] } })
      setFindByID({ 'program:16': PROGRAM_16 })
      stageEvent(
        completedEvent(
          {
            id,
            payment_status: 'paid',
            amount_total: 4700,
            currency: 'pln',
            customer_details: { email: BUYER },
            metadata: { programId: '16', ...utm },
          },
          `evt_${id}`,
        ),
      )
      await POST(makeReq())
      return create.mock.calls.map(([arg]) => arg).find((arg) => arg.collection === 'orders')?.data
    }
    expect(
      await order('cs_utm', { utm_source: 'meta', utm_medium: 'cpc', utm_campaign: '2a_test1', utm_content: 'vid1_przed_po' }),
    ).toMatchObject({ utmSource: 'meta', utmMedium: 'cpc', utmCampaign: '2a_test1', utmContent: 'vid1_przed_po' })
    for (const [id, utm] of [
      ['cs_none', {}],
      ['cs_bad', { utm_source: 'ada@example.invalid', utm_content: '<b>x</b>' }],
    ] as const) {
      const row = await order(id, utm)
      expect(row).toMatchObject({ stripeSessionId: id, amountPaid: 4700 })
      expect(Object.keys(row).filter((key) => key.startsWith('utm'))).toEqual([])
    }
  })

  it('a session already in the ledger keeps the grant but sends no second emails', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] }, order: { id: 1, stripeSessionId: 'cs_dup' } })
    setFindByID({ 'program:16': PROGRAM_16 })
    stageEvent(
      completedEvent({
        id: 'cs_dup',
        payment_status: 'paid',
        amount_total: 4700,
        currency: 'pln',
        customer_details: { email: BUYER },
        metadata: { programId: '16', utm_source: 'other' },
      }, 'evt_second'),
    )
    await POST(makeReq())
    // Neither a second order nor another source on the first one.
    expect(create).not.toHaveBeenCalledWith(expect.objectContaining({ collection: 'orders' }))
    expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ collection: 'orders' }))
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ collection: 'users' }))
    expect(sendCourseAccessEmail).not.toHaveBeenCalled()
    expect(sendSellerSaleNotification).not.toHaveBeenCalled()
  })

  it('a PARTIAL refund keeps access and stamps the order', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [22] }, order: { id: 1, stripeSessionId: 'cs_audit' } })
    sessionsList.mockResolvedValue({
      data: [{ id: 'cs_audit', customer_details: { email: BUYER }, metadata: { programId: '22' } }],
    })
    stageEvent(refundedEvent({ payment_intent: 'pi_p', refunded: false, amount_refunded: 24900 }))
    const res = await POST(makeReq())
    expect(res.status).toBe(200)
    expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ collection: 'users' }))
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ collection: 'orders', id: 1, data: expect.objectContaining({ refundedAmount: 24900 }) }),
    )
    expect(notifyEvent).toHaveBeenCalledWith('refund', expect.objectContaining({ item: expect.stringContaining('częściowy') }))
  })
})

// ── order bump + Meta Conversions API ───────────────────────────────────────

describe('order bump + Meta CAPI Purchase', () => {
  const MAIN = { id: 23, slug: 'strona-bez-ai-slopu', title: 'Strona bez AI-slopu', priceCents: 4700, currency: 'pln' }
  const BUMP = { id: 30, slug: 'paczka-10-briefow-branzowych', title: 'Paczka 10 briefów', priceCents: 2700, currency: 'pln' }
  const fetchMock = vi.fn()
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')

  function bumpSession(over: Record<string, unknown> = {}, md: Record<string, string> = {}) {
    return courseSession({
      id: 'cs_bump_1',
      amount_total: 7400,
      customer_details: { email: ' Buyer@Example.com ' },
      metadata: {
        programId: '23',
        bumpProgramId: '30',
        bumpSlug: 'paczka-10-briefow-branzowych',
        expectedCents: '7400',
        expectedCurrency: 'pln',
        termsConsentAt: '2026-12-13T00:00:00Z',
        ...md,
      },
      ...over,
    })
  }
  const CONSENT = { metaConsent: '1', metaFbp: 'fb.1.1765650000000.123', metaUa: 'Mozilla/5.0 test' }

  beforeEach(() => {
    process.env.META_PIXEL_ID = '1160482019688244'
    process.env.META_CAPI_TOKEN = 'capi_tok'
    delete process.env.META_CAPI_TEST_CODE
    fetchMock.mockReset()
    fetchMock.mockResolvedValue(new Response('{"events_received":1}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    setFindByID({ 'program:23': MAIN, 'program:30': BUMP })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    delete process.env.META_PIXEL_ID
    delete process.env.META_CAPI_TOKEN
    delete process.env.META_CAPI_TEST_CODE
  })

  const grantedIds = () =>
    update.mock.calls
      .filter(([a]) => (a as { collection: string }).collection === 'users')
      .map(([a]) => (a as { data: { purchases: unknown[] } }).data.purchases)

  it('grants main + bump in ONE users update', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [16] } })
    stageEvent(completedEvent(bumpSession()))
    expect((await POST(makeReq())).status).toBe(200)
    expect(grantedIds()).toEqual([[16, 23, 30]])
  })

  it('bumpProgramId without a stamped expectedCents grants the main course only and alerts', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    const s = bumpSession()
    delete (s.metadata as Record<string, string>).expectedCents
    stageEvent(completedEvent(s))
    await POST(makeReq())
    expect(grantedIds()).toEqual([[23]])
    expect(notifyEvent).toHaveBeenCalledWith('bump_dropped', expect.anything())
  })

  it('a bump id that no longer resolves still grants the main course and alerts', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    setFindByID({ 'program:23': MAIN })
    stageEvent(completedEvent(bumpSession()))
    await POST(makeReq())
    expect(grantedIds()).toEqual([[23]])
    expect(notifyEvent).toHaveBeenCalledWith('bump_dropped', expect.anything())
  })

  it('with consent: sends one Purchase with hashed email, value 74, both content ids', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    stageEvent(completedEvent(bumpSession({}, CONSENT)))
    await POST(makeReq())

    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://graph.facebook.com/v26.0/1160482019688244/events')
    expect(url).not.toContain('capi_tok')
    const body = JSON.parse(init.body)
    const ev = body.data[0]
    expect(body.access_token).toBe('capi_tok')
    expect(body.test_event_code).toBeUndefined()
    expect(ev.event_name).toBe('Purchase')
    expect(ev.event_id).toBe('cs_bump_1')
    expect(ev.action_source).toBe('website')
    expect(ev.user_data.em).toEqual([sha('buyer@example.com')])
    expect(ev.user_data.fbp).toBe('fb.1.1765650000000.123')
    expect(ev.user_data.client_user_agent).toBe('Mozilla/5.0 test')
    expect(ev.custom_data).toEqual({
      currency: 'PLN',
      value: 74,
      content_ids: ['strona-bez-ai-slopu', 'paczka-10-briefow-branzowych'],
      content_type: 'product',
    })
  })

  it('main course alone with consent: value 47', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    stageEvent(
      completedEvent(
        courseSession({
          amount_total: 4700,
          metadata: { programId: '23', expectedCents: '4700', expectedCurrency: 'pln', ...CONSENT },
        }),
      ),
    )
    await POST(makeReq())
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).data[0].custom_data.value).toBe(47)
  })

  it('META_CAPI_TEST_CODE is passed as test_event_code', async () => {
    const { POST } = await import('./route')
    process.env.META_CAPI_TEST_CODE = 'TEST123'
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    stageEvent(completedEvent(bumpSession({}, CONSENT)))
    await POST(makeReq())
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).test_event_code).toBe('TEST123')
  })

  it('without consent: no request to Meta', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    stageEvent(completedEvent(bumpSession({}, { metaFbp: 'fb.1.1.1' })))
    await POST(makeReq())
    expect(fetchMock).not.toHaveBeenCalled()
    expect(grantedIds()).toEqual([[23, 30]])
  })

  it('without META_CAPI_TOKEN: no request to Meta', async () => {
    const { POST } = await import('./route')
    delete process.env.META_CAPI_TOKEN
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    stageEvent(completedEvent(bumpSession({}, CONSENT)))
    await POST(makeReq())
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('a Meta network error does not break the grant or the 200', async () => {
    const { POST } = await import('./route')
    fetchMock.mockRejectedValue(new Error('ECONNRESET'))
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    stageEvent(completedEvent(bumpSession({}, CONSENT)))
    const res = await POST(makeReq())
    expect(res.status).toBe(200)
    expect(grantedIds()).toEqual([[23, 30]])
    expect(sendCourseAccessEmail).toHaveBeenCalledWith(
      expect.objectContaining({ bump: { title: 'Paczka 10 briefów' } }),
    )
  })

  it('a DB error while loading the bump throws (500, Stripe retries) before any grant', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    findByID.mockImplementation(async ({ id }: { id: unknown }) => {
      if (id === 30) throw new Error('connection reset')
      return MAIN
    })
    stageEvent(completedEvent(bumpSession()))
    const outcome = await POST(makeReq()).then(
      (r) => r.status,
      () => 'threw',
    )
    expect([500, 'threw']).toContain(outcome)
    expect(grantedIds()).toEqual([])
  })

  it('promo code on a bump order: paid + discount covering the total grants both', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    stageEvent(
      completedEvent(bumpSession({ amount_total: 6660, total_details: { amount_discount: 740 } })),
    )
    await POST(makeReq())
    expect(grantedIds()).toEqual([[23, 30]])
  })

  it('consent stamp without a user agent: no request to Meta (it would be rejected)', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] } })
    stageEvent(completedEvent(bumpSession({}, { metaConsent: '1' })))
    await POST(makeReq())
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('re-delivered session (already in the ledger): grant re-applied, Purchase NOT re-sent', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [] }, order: { id: 1 } })
    stageEvent(completedEvent(bumpSession({}, CONSENT)))
    await POST(makeReq())
    expect(grantedIds()).toEqual([[23, 30]])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('full refund revokes both the main course and the bump', async () => {
    const { POST } = await import('./route')
    setFind({ user: { id: 5, email: BUYER, purchases: [16, 23, 30] } })
    sessionsList.mockResolvedValue({ data: [bumpSession()] })
    stageEvent(refundedEvent({ payment_intent: 'pi_1', amount_refunded: 7400 }))
    await POST(makeReq())
    expect(grantedIds()).toEqual([[16]])
  })
})
