/**
 * Tests for POST /api/courses/checkout — the courses twin of the apps checkout.
 *
 * Harness notes:
 * - The route calls `getPayload({ config })` (from `payload`) then `.find(...)`
 *   to load the Program by slug. We mock the `payload` module so `getPayload`
 *   resolves a stub exposing a `find` spy we control per-test.
 * - The route constructs `new Stripe(...)` lazily and calls
 *   `checkout.sessions.create`. We mock the `stripe` default export to a class
 *   whose instances expose a shared `sessions.create` spy, so we can assert the
 *   metadata + URLs passed to Stripe.
 * - NextRequest needs a full URL in Node env. We use `http://localhost/...`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// ── module mocks (hoisted) ─────────────────────────────────────────────────

const sessionsCreate = vi.fn()

vi.mock('stripe', () => {
  // The route does `new Stripe(key)` then `.checkout.sessions.create(...)`.
  class StripeMock {
    checkout = { sessions: { create: sessionsCreate } }
    constructor(_key?: string) {}
  }
  return { default: StripeMock }
})

const find = vi.fn()
const auth = vi.fn(async (): Promise<{ user: unknown }> => ({ user: null }))

vi.mock('payload', () => ({
  getPayload: vi.fn(async () => ({ find, auth })),
}))

// `@payload-config` resolves to the heavy Payload config at import time; stub it
// so importing the route doesn't pull the whole CMS into the test.
vi.mock('@payload-config', () => ({ default: Promise.resolve({}) }))

const notifyEvent = vi.fn(async () => {})
vi.mock('@/utilities/notify', () => ({ notifyEvent }))

// ── helpers ────────────────────────────────────────────────────────────────

// The route limits requests per address; every test request comes from its own.
let client = 0
const from = () => ({ 'x-forwarded-for': `198.51.100.${++client}` })

function makeReq(body: Record<string, unknown>): NextRequest {
  return new NextRequest('http://localhost/api/courses/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...from() },
    body: JSON.stringify(body),
  })
}

function mockProgram(program: Record<string, unknown> | null) {
  find.mockResolvedValue({ docs: program ? [program] : [] })
}

const PAID_PROGRAM = {
  id: 16,
  title: 'Pro Phase 2',
  pricing: 'paid',
  priceCents: 4700,
  currency: 'pln',
  stripePriceId: 'price_1',
  slug: 'kurs',
}

// ── tests ──────────────────────────────────────────────────────────────────

describe('POST /api/courses/checkout', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.STRIPE_SECRET_KEY = 'sk_test_x'
    sessionsCreate.mockResolvedValue({ url: 'https://checkout.stripe.com/x' })
  })

  it('rejects without consent (400)', async () => {
    const { POST } = await import('./route')
    mockProgram(PAID_PROGRAM)
    const res = await POST(makeReq({ slug: 'kurs', consent: false, locale: 'pl' }))
    expect(res.status).toBe(400)
    expect(sessionsCreate).not.toHaveBeenCalled()
  })

  it('rejects unknown program (404)', async () => {
    const { POST } = await import('./route')
    mockProgram(null)
    const res = await POST(makeReq({ slug: 'nope', consent: true, locale: 'pl' }))
    expect(res.status).toBe(404)
    expect(sessionsCreate).not.toHaveBeenCalled()
  })

  it('creates a session with programId + server-stamped consent metadata', async () => {
    const { POST } = await import('./route')
    mockProgram(PAID_PROGRAM)
    const res = await POST(makeReq({ slug: 'kurs', consent: true, locale: 'pl' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ url: 'https://checkout.stripe.com/x' })

    expect(sessionsCreate).toHaveBeenCalledOnce()
    const arg = sessionsCreate.mock.calls[0][0]
    expect(arg.metadata.programId).toBe('16')
    expect(arg.metadata.withdrawalConsent).toBe('true')
    expect(typeof arg.metadata.withdrawalConsentAt).toBe('string')
    expect(arg.metadata.locale).toBe('pl')
    // success_url -> courses "check your email" page; cancel_url -> back to slug.
    expect(arg.success_url).toMatch(/\/success$/)
    expect(arg.cancel_url).toMatch(/\/kurs$/)
  })

  it('terms-only program stamps termsConsent* and NO withdrawal waiver', async () => {
    const { POST } = await import('./route')
    // Reservation-style purchase: buyer accepts terms only — the metadata must
    // never claim an Art. 38 withdrawal waiver they did not give.
    mockProgram({ ...PAID_PROGRAM, checkoutConsentMode: 'terms-only' })
    const res = await POST(makeReq({ slug: 'kurs', consent: true, locale: 'pl' }))
    expect(res.status).toBe(200)

    const arg = sessionsCreate.mock.calls[0][0]
    expect(arg.metadata.termsConsent).toBe('true')
    expect(typeof arg.metadata.termsConsentAt).toBe('string')
    expect(arg.metadata.withdrawalConsent).toBeUndefined()
    expect(arg.metadata.withdrawalConsentAt).toBeUndefined()
  })

  it('stamps the UTM of the visit, from the form and from JSON; a bad value is dropped and never blocks the sale', async () => {
    const { POST } = await import('./route')
    mockProgram(PAID_PROGRAM)
    const utm = { utm_source: 'meta', utm_medium: 'cpc', utm_campaign: '2a_test1', utm_content: 'vid1_przed_po' }
    const form = (fields: Record<string, string>) =>
      new NextRequest('http://localhost/api/courses/checkout', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ slug: 'kurs', consent: 'on', ...fields }),
      })
    expect((await POST(form(utm))).status).toBe(303)
    expect((await POST(makeReq({ slug: 'kurs', consent: true, ...utm }))).status).toBe(200)
    for (const [arg] of sessionsCreate.mock.calls) expect(arg.metadata).toMatchObject(utm)

    sessionsCreate.mockClear()
    const bad = [
      {},
      { utm_source: '', utm_medium: ' ' },
      { utm_source: 'x'.repeat(5000), utm_content: 'ada@example.invalid' },
      { utm_source: 'a\nb', utm_campaign: '<script>' },
    ]
    for (const fields of bad) expect((await POST(form(fields as Record<string, string>))).status).toBe(303)
    expect((await POST(makeReq({ slug: 'kurs', consent: true, utm_source: { a: 1 }, utm_medium: 7 }))).status).toBe(200)
    for (const [arg] of sessionsCreate.mock.calls) {
      expect(Object.keys(arg.metadata).filter((key) => key.startsWith('utm'))).toEqual([])
    }
  })

  it('form POST (external landing) redirects 303 to Stripe and honors the consent gate', async () => {
    const { POST } = await import('./route')
    mockProgram({ ...PAID_PROGRAM, checkoutConsentMode: 'terms-only' })

    const makeForm = (body: string) =>
      new NextRequest('http://localhost/api/courses/checkout', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      })

    // Without the checkbox the server gate must still refuse — the browser's
    // `required` is UX, THIS is the legal gate.
    const denied = await POST(makeForm('slug=kurs&locale=pl'))
    expect(denied.status).toBe(400)
    expect(sessionsCreate).not.toHaveBeenCalled()

    const res = await POST(makeForm('slug=kurs&consent=on&locale=pl'))
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('https://checkout.stripe.com/x')
    const arg = sessionsCreate.mock.calls[0][0]
    expect(arg.metadata.termsConsent).toBe('true')
    expect(arg.metadata.withdrawalConsent).toBeUndefined()
  })

  it('rejects a free/un-priced program (400)', async () => {
    const { POST } = await import('./route')
    mockProgram({ id: 9, title: 'Free', pricing: 'free', slug: 'free' })
    const res = await POST(makeReq({ slug: 'free', consent: true, locale: 'pl' }))
    expect(res.status).toBe(400)
    expect(sessionsCreate).not.toHaveBeenCalled()
  })

  it('rejects a closed edition (salesClosed) even though it still has a price (400)', async () => {
    const { POST } = await import('./route')
    mockProgram({ ...PAID_PROGRAM, salesClosed: true })
    const res = await POST(makeReq({ slug: 'kurs', consent: true, locale: 'pl' }))
    expect(res.status).toBe(400)
    expect(sessionsCreate).not.toHaveBeenCalled()
  })
})

// ── order bump + Meta consent ──────────────────────────────────────────────

const MAIN = {
  id: 23,
  title: 'Strona bez AI-slopu',
  slug: 'strona-bez-ai-slopu',
  pricing: 'paid',
  priceCents: 4700,
  currency: 'pln',
  checkoutConsentMode: 'terms-only',
}
const BUMP = {
  id: 30,
  title: 'Paczka 10 gotowych briefów i promptów dla polskich branż',
  slug: 'paczka-10-briefow-branzowych',
  pricing: 'paid',
  // Stand-alone price; inside the course checkout the pair price from orderBump.ts (2700) applies.
  priceCents: 4900,
  currency: 'pln',
  checkoutConsentMode: 'terms-only',
}

/** find() answers by the slug in the where clause, like the DB would. */
function mockPrograms(...programs: Array<Record<string, unknown>>) {
  find.mockImplementation(async ({ where }: { where: { slug: { equals: string } } }) => ({
    docs: programs.filter((p) => p.slug === where.slug.equals),
  }))
}

function landingForm(body: string, origin: string | null = 'https://strony.devince.dev') {
  return new NextRequest('http://localhost/api/courses/checkout', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'Mozilla/5.0 test',
      ...from(),
      ...(origin ? { origin } : {}),
    },
    body,
  })
}

const BASE = 'slug=strona-bez-ai-slopu&consent=on&locale=pl'
const amounts = (arg: { line_items: Array<{ price_data?: { unit_amount: number } }> }) =>
  arg.line_items.map((li) => li.price_data?.unit_amount)

describe('POST /api/courses/checkout — order bump', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.STRIPE_SECRET_KEY = 'sk_test_x'
    sessionsCreate.mockResolvedValue({ url: 'https://checkout.stripe.com/x' })
  })

  it('main course alone: one 47 zł line item, expectedCents stamped, no bump metadata', async () => {
    const { POST } = await import('./route')
    mockPrograms(MAIN, BUMP)
    const res = await POST(landingForm(BASE))
    expect(res.status).toBe(303)
    const arg = sessionsCreate.mock.calls[0][0]
    expect(amounts(arg)).toEqual([4700])
    expect(arg.metadata.expectedCents).toBe('4700')
    expect(arg.metadata.expectedCurrency).toBe('pln')
    expect(arg.metadata.bumpProgramId).toBeUndefined()
  })

  it('main + bump: bump at the pair price (27 zł, not its 49 zł stand-alone price), expectedCents 7400', async () => {
    const { POST } = await import('./route')
    mockPrograms(MAIN, BUMP)
    const res = await POST(landingForm(`${BASE}&bumpSlug=paczka-10-briefow-branzowych`))
    expect(res.status).toBe(303)
    const arg = sessionsCreate.mock.calls[0][0]
    expect(amounts(arg)).toEqual([4700, 2700])
    expect(arg.metadata.expectedCents).toBe('7400')
    expect(arg.metadata.programId).toBe('23')
    expect(arg.metadata.bumpProgramId).toBe('30')
    expect(arg.metadata.bumpSlug).toBe('paczka-10-briefow-branzowych')
  })

  it('landing traffic: back link to the landing form, no promo-code field, Devince branding, guarantee line', async () => {
    const { POST } = await import('./route')
    mockPrograms(MAIN, BUMP)
    await POST(landingForm(BASE))
    const arg = sessionsCreate.mock.calls[0][0]
    expect(arg.cancel_url).toBe('https://strony.devince.dev/#zamow')
    expect(arg.allow_promotion_codes).toBe(false)
    expect(arg.branding_settings).toEqual({ display_name: 'Devince' })
    expect(arg.custom_text.submit.message).toContain('60 dni')

    // Back from Stripe with the source of the visit, only as far as it is usable.
    sessionsCreate.mockClear()
    await POST(landingForm(`${BASE}&utm_source=meta&utm_content=a%26b%23c`))
    expect(sessionsCreate.mock.calls[0][0].cancel_url).toBe('https://strony.devince.dev/?utm_source=meta#zamow')
  })

  it('any other origin keeps the platform back link and promo codes (a forged Origin cannot redirect elsewhere)', async () => {
    const { POST } = await import('./route')
    for (const origin of ['https://evil.example', null]) {
      sessionsCreate.mockClear()
      mockPrograms(MAIN, BUMP)
      await POST(landingForm(BASE, origin))
      const arg = sessionsCreate.mock.calls[0][0]
      expect(arg.cancel_url).toMatch(/\/strona-bez-ai-slopu$/)
      expect(arg.allow_promotion_codes).toBe(true)
    }
  })

  it('a bumpSlug outside the allowlist is ignored: main course only', async () => {
    const { POST } = await import('./route')
    const other = { ...BUMP, id: 31, slug: 'drogi-kurs', priceCents: 99900 }
    mockPrograms(MAIN, BUMP, other)
    const res = await POST(landingForm(`${BASE}&bumpSlug=drogi-kurs`))
    expect(res.status).toBe(303)
    const arg = sessionsCreate.mock.calls[0][0]
    expect(amounts(arg)).toEqual([4700])
    expect(arg.metadata.bumpProgramId).toBeUndefined()
  })

  it('allowed bump that is unpublished or closed drops out with an alert; main still sells', async () => {
    const { POST } = await import('./route')
    for (const programs of [[MAIN], [MAIN, { ...BUMP, salesClosed: true }]]) {
      vi.clearAllMocks()
      sessionsCreate.mockResolvedValue({ url: 'https://checkout.stripe.com/x' })
      mockPrograms(...programs)
      const res = await POST(landingForm(`${BASE}&bumpSlug=paczka-10-briefow-branzowych`))
      expect(res.status).toBe(303)
      const arg = sessionsCreate.mock.calls[0][0]
      expect(amounts(arg)).toEqual([4700])
      expect(arg.metadata.expectedCents).toBe('4700')
      expect(notifyEvent).toHaveBeenCalledWith('bump_dropped', expect.anything())
    }
  })

  it('a bump with a different consent mode, currency or a Stripe Price ID drops out', async () => {
    const { POST } = await import('./route')
    const variants = [
      { ...BUMP, checkoutConsentMode: 'digital-content' },
      { ...BUMP, currency: 'eur' },
      { ...BUMP, stripePriceId: 'price_bump' },
    ]
    for (const bad of variants) {
      vi.clearAllMocks()
      sessionsCreate.mockResolvedValue({ url: 'https://checkout.stripe.com/x' })
      mockPrograms(MAIN, bad)
      await POST(landingForm(`${BASE}&bumpSlug=paczka-10-briefow-branzowych`))
      const arg = sessionsCreate.mock.calls[0][0]
      expect(amounts(arg)).toEqual([4700])
      expect(arg.metadata.bumpProgramId).toBeUndefined()
      expect(notifyEvent).toHaveBeenCalledWith('bump_dropped', expect.anything())
    }
  })

  it('a main program priced by Stripe Price ID never takes a bump (total would be unverifiable)', async () => {
    const { POST } = await import('./route')
    mockPrograms({ ...MAIN, stripePriceId: 'price_1' }, BUMP)
    await POST(landingForm(`${BASE}&bumpSlug=paczka-10-briefow-branzowych`))
    const arg = sessionsCreate.mock.calls[0][0]
    expect(arg.line_items).toHaveLength(1)
    expect(arg.metadata.expectedCents).toBeUndefined()
    expect(arg.metadata.bumpProgramId).toBeUndefined()
  })
})

describe('POST /api/courses/checkout — Meta consent', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.STRIPE_SECRET_KEY = 'sk_test_x'
    sessionsCreate.mockResolvedValue({ url: 'https://checkout.stripe.com/x' })
    mockPrograms(MAIN, BUMP)
  })

  const FBP = 'fb.1.1765650000000.1234567890'
  const FBC = 'fb.1.1765650000000.IwAR-abc_DEF.123'

  it('metaConsent=1 from the landing stamps consent, fbp, fbc and the user agent', async () => {
    const { POST } = await import('./route')
    await POST(landingForm(`${BASE}&metaConsent=1&fbp=${FBP}&fbc=${FBC}`))
    const md = sessionsCreate.mock.calls[0][0].metadata
    expect(md.metaConsent).toBe('1')
    expect(md.metaFbp).toBe(FBP)
    expect(md.metaFbc).toBe(FBC)
    expect(md.metaUa).toBe('Mozilla/5.0 test')
  })

  it('no consent: no Meta data at all, even when cookies are posted', async () => {
    const { POST } = await import('./route')
    await POST(landingForm(`${BASE}&metaConsent=&fbp=${FBP}&fbc=${FBC}`))
    const md = sessionsCreate.mock.calls[0][0].metadata
    for (const k of ['metaConsent', 'metaFbp', 'metaFbc', 'metaUa']) expect(md[k]).toBeUndefined()
  })

  it('consent asserted by any other origin (or none) is ignored', async () => {
    const { POST } = await import('./route')
    for (const origin of ['https://evil.example', null]) {
      sessionsCreate.mockClear()
      await POST(landingForm(`${BASE}&metaConsent=1&fbp=${FBP}`, origin))
      expect(sessionsCreate.mock.calls[0][0].metadata.metaConsent).toBeUndefined()
    }
  })

  it('malformed or oversized cookies are dropped, consent kept', async () => {
    const { POST } = await import('./route')
    const longFbc = `fb.1.1.${'a'.repeat(600)}`
    await POST(landingForm(`${BASE}&metaConsent=1&fbp=x%3Cscript%3E&fbc=${longFbc}`))
    const md = sessionsCreate.mock.calls[0][0].metadata
    expect(md.metaConsent).toBe('1')
    expect(md.metaFbp).toBeUndefined()
    expect(md.metaFbc).toBeUndefined()
  })
})

describe('POST /api/courses/checkout — who is logged in', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.STRIPE_SECRET_KEY = 'sk_test_x'
    sessionsCreate.mockResolvedValue({ url: 'https://checkout.stripe.com/x' })
    mockPrograms(MAIN, BUMP)
  })
  const login = (user: Record<string, unknown>) =>
    auth.mockResolvedValueOnce({ user: { email: 'me@example.com', roles: ['customer'], ...user } })
  const json = () => makeReq({ slug: MAIN.slug, consent: true, locale: 'pl', bumpSlug: BUMP.slug })

  it('an owner goes to the course, from the button and from a landing form; no payment is opened', async () => {
    const { POST } = await import('./route')
    login({ purchases: [MAIN.id] })
    expect(await (await POST(json())).json()).toEqual({ url: `https://courses.devince.dev/${MAIN.slug}` })
    login({ purchases: [{ id: MAIN.id }] })
    const res = await POST(landingForm(BASE))
    expect([res.status, res.headers.get('location')]).toEqual([303, `https://courses.devince.dev/${MAIN.slug}`])
    expect(sessionsCreate).not.toHaveBeenCalled()
  })

  it("a buyer pays under the account's e-mail, and not for an add-on they have", async () => {
    const { POST } = await import('./route')
    login({ purchases: [BUMP.id] })
    await POST(json())
    const arg = sessionsCreate.mock.calls[0][0]
    expect(arg.customer_email).toBe('me@example.com')
    expect(amounts(arg)).toEqual([4700])
    expect(arg.metadata.expectedCents).toBe('4700')
    expect(notifyEvent).not.toHaveBeenCalledWith('bump_dropped', expect.anything())
  })

  it('nobody logged in, or an admin trying a purchase: Stripe asks for the e-mail', async () => {
    const { POST } = await import('./route')
    await POST(json())
    login({ roles: ['admin'], purchases: [MAIN.id] })
    await POST(json())
    expect(sessionsCreate.mock.calls.map(([arg]) => 'customer_email' in arg)).toEqual([false, false])
  })

  it('one address cannot open checkout sessions without end', async () => {
    const { POST } = await import('./route')
    const flood = () => {
      const req = json()
      req.headers.set('x-forwarded-for', '203.0.113.50')
      return POST(req)
    }
    const statuses = []
    for (let i = 0; i < 21; i++) statuses.push((await flood()).status)
    expect(statuses.filter((status) => status === 200)).toHaveLength(20)
    expect(statuses[20]).toBe(429)
  })
})
