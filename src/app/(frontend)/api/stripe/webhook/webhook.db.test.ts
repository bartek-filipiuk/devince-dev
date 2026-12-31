/**
 * The paid path against the REAL Payload and a REAL database. The mocked tests next door stayed green
 * while every buyer without an account paid and got nothing: a mocked `payload.create` accepts anything.
 *
 * Only Stripe and the outgoing e-mails are replaced. Runs when TEST_DATABASE_URI points at a throwaway,
 * migrated Postgres (CI does; see .github/workflows/ci.yml), otherwise skipped:
 *   DATABASE_URI=<throwaway> PAYLOAD_SECRET=x pnpm payload migrate
 *   TEST_DATABASE_URI=<throwaway> pnpm test:int webhook.db
 */
import { randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'
import type { Payload } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const constructEvent = vi.fn()
const sessionsList = vi.fn()
const retrieveIntent = vi.fn()
const notifyEvent = vi.fn(async (_kind: string, _payload: { item?: string; orderId?: string }) => {})
vi.mock('@/utilities/notify', () => ({ notifyEvent }))
vi.mock('stripe', () => ({
  default: class {
    webhooks = { constructEvent }
    checkout = { sessions: { list: sessionsList } }
    paymentIntents = { retrieve: retrieveIntent }
  },
}))
const sendCourseAccessEmail = vi.fn(async (_mail: { to: string; token: string; isNew: boolean }) => {})
vi.mock('@/utilities/brevo', () => ({
  sendCourseAccessEmail,
  sendDownloadLinkEmail: vi.fn(),
  sendSellerSaleNotification: vi.fn(async () => {}),
}))

const DB = process.env.TEST_DATABASE_URI

describe.skipIf(!DB)('a paid course, real database', () => {
  let payload: Payload
  let programId: number

  beforeAll(async () => {
    vi.stubEnv('DATABASE_URI', DB)
    vi.stubEnv('PAYLOAD_SECRET', 'test-only-not-a-secret')
    const { getPayload } = await import('payload')
    payload = await getPayload({ config: (await import('@payload-config')).default })
    const program = await payload.create({
      collection: 'program',
      overrideAccess: true,
      context: { disableRevalidate: true },
      data: {
        title: 'Test course',
        slug: `test-${randomUUID()}`,
        type: 'course',
        pricing: 'paid',
        priceCents: 4700,
        currency: 'pln',
        _status: 'published',
      } as never,
    })
    programId = program.id as number
  }, 60_000)

  afterAll(async () => {
    await payload?.destroy()
    vi.unstubAllEnvs()
  })

  beforeEach(() => vi.clearAllMocks())

  async function send(type: string, object: Record<string, unknown>, id = `evt_${randomUUID()}`, ageSeconds = 0) {
    constructEvent.mockReturnValueOnce({ id, type, created: Date.now() / 1000 - ageSeconds, data: { object } })
    const { POST } = await import('./route')
    return (await POST(new NextRequest('http://localhost/api/stripe/webhook', { method: 'POST', body: '{}' }))).status
  }

  const checkout = (email: string, id = `cs_${randomUUID()}`, over: Record<string, unknown> = {}) => ({
    id,
    payment_status: 'paid',
    amount_total: 4700,
    currency: 'pln',
    customer_details: { email },
    metadata: { programId: String(programId), expectedCents: '4700', expectedCurrency: 'pln' },
    ...over,
  })

  async function pay(email: string, eventId = `evt_${randomUUID()}`, sessionId = `cs_${randomUUID()}`) {
    return { status: await send('checkout.session.completed', checkout(email, sessionId), eventId), eventId, sessionId }
  }

  async function refund(session: Record<string, unknown>, amount = 4700) {
    sessionsList.mockResolvedValueOnce({ data: [session] })
    return send('charge.refunded', {
      id: `ch_${randomUUID()}`,
      payment_intent: 'pi_1',
      refunded: amount === 4700,
      amount_refunded: amount,
      currency: 'pln',
    })
  }

  const attention = () => notifyEvent.mock.calls.filter(([kind]) => kind === 'needs_attention').map(([, p]) => p.orderId)

  const accounts = async (email: string) =>
    (await payload.find({ collection: 'users', where: { email: { equals: email } }, depth: 0, overrideAccess: true }))
      .docs
  const orders = async (sessionId: string) =>
    (
      await payload.find({
        collection: 'orders',
        where: { stripeSessionId: { equals: sessionId } },
        overrideAccess: true,
      })
    ).totalDocs

  it('a first-time buyer gets the account, the course, the order and a link that sets a password', async () => {
    const email = `new-${randomUUID()}@example.com`
    const { status, eventId, sessionId } = await pay(email)
    expect(status).toBe(200)
    expect((await accounts(email)).map((user) => user.purchases)).toEqual([[programId]])
    expect(await orders(sessionId)).toBe(1)
    const mail = sendCourseAccessEmail.mock.calls[0]?.[0]
    expect(mail).toMatchObject({ to: email, isNew: true })
    await payload.resetPassword({
      collection: 'users',
      data: { token: mail!.token, password: 'chosen-by-the-buyer' },
      overrideAccess: true,
    })
    const login = await payload.login({ collection: 'users', data: { email, password: 'chosen-by-the-buyer' } })
    expect(login.user.email).toBe(email)

    // Stripe delivers the same event again: nothing twice.
    expect((await pay(email, eventId, sessionId)).status).toBe(200)
    expect(await orders(sessionId)).toBe(1)
    expect(sendCourseAccessEmail).toHaveBeenCalledTimes(1)
  })

  it('a returning buyer who types the e-mail in another case keeps the one account', async () => {
    const id = randomUUID()
    await pay(`jan-${id}@example.com`)
    const { status, sessionId } = await pay(`Jan-${id.toUpperCase()}@Example.com`)
    expect(status).toBe(200)
    expect(await accounts(`jan-${id}@example.com`)).toHaveLength(1)
    expect(await orders(sessionId)).toBe(1)
    expect(sendCourseAccessEmail.mock.calls[1]?.[0]).toMatchObject({ isNew: false })
  })

  it('a code for the whole price gives the course; a session that is free without a code does not', async () => {
    const free = { payment_status: 'no_payment_required', amount_total: 0 }
    const [withCode, without] = [`code-${randomUUID()}@example.com`, `free-${randomUUID()}@example.com`]
    const code = checkout(withCode, undefined, { ...free, total_details: { amount_discount: 4700 } })
    expect(await send('checkout.session.completed', code)).toBe(200)
    expect((await accounts(withCode)).map((user) => user.purchases)).toEqual([[programId]])
    expect(await send('checkout.session.completed', checkout(without, undefined, free))).toBe(200)
    expect(await accounts(without)).toHaveLength(0)
    expect(notifyEvent).toHaveBeenCalledWith('payment_mismatch', expect.anything())
  })

  it('a course that no longer exists is refused with an alert; a database error is retried', async () => {
    const gone = checkout('gone@example.com', undefined, { metadata: { programId: '999999' } })
    expect(await send('checkout.session.completed', gone)).toBe(200)
    expect(notifyEvent).toHaveBeenCalledWith('payment_mismatch', expect.anything())
    vi.clearAllMocks()
    const broken = vi.spyOn(payload, 'findByID').mockRejectedValueOnce(new Error('connection lost'))
    expect((await pay(`db-${randomUUID()}@example.com`)).status).toBe(500)
    expect(notifyEvent.mock.calls.map(([kind]) => kind)).toEqual(['fulfillment_failed'])
    broken.mockRestore()
  })

  it('bought twice: the owner is told, the refund of one keeps the course, the refund of both takes it', async () => {
    const email = `twice-${randomUUID()}@example.com`
    const first = await pay(email)
    expect(attention()).toEqual([])
    const second = await pay(email.toUpperCase())
    expect(attention()).toEqual([second.sessionId])
    expect(await refund(checkout(email.toUpperCase(), second.sessionId))).toBe(200)
    expect((await accounts(email))[0].purchases).toEqual([programId])
    expect(await refund(checkout(email, first.sessionId), 1000)).toBe(200)
    expect((await accounts(email))[0].purchases).toEqual([programId])
    expect(await refund(checkout(email, first.sessionId))).toBe(200)
    expect((await accounts(email))[0].purchases ?? []).toEqual([])
  })

  it('a delivery repeated after the refund gives nothing; repeated without a refund it still gives the course', async () => {
    const [refunded, late] = [`refunded-${randomUUID()}@example.com`, `late-${randomUUID()}@example.com`]
    const again = (email: string, charge: object) => {
      retrieveIntent.mockResolvedValueOnce({ latest_charge: charge })
      const session = checkout(email, undefined, { payment_intent: 'pi_1' })
      return send('checkout.session.completed', session, undefined, 3600)
    }
    expect(await again(refunded, { refunded: true })).toBe(200)
    expect(await accounts(refunded)).toHaveLength(0)
    expect(attention()).toHaveLength(1)
    expect(await again(late, { refunded: false })).toBe(200)
    expect((await accounts(late)).map((user) => user.purchases)).toEqual([[programId]])
  })

  it('a refund that cannot take the access back is reported, or retried', async () => {
    const email = `moved-${randomUUID()}@example.com`
    const { sessionId } = await pay(email)
    const [user] = await accounts(email)
    await payload.update({ collection: 'users', id: user.id, data: { email: `new-${email}` }, overrideAccess: true })
    expect(await refund(checkout(email, sessionId))).toBe(200)
    expect(attention()).toEqual([sessionId])
    sessionsList.mockRejectedValueOnce(new Error('Stripe is down'))
    expect(await send('charge.refunded', { id: 'ch', payment_intent: 'pi_1', refunded: true, amount_refunded: 1 })).toBe(500)
  })

  it('a free course claimed by a new e-mail creates the account too', async () => {
    const { grantCourseAccess } = await import('@/utilities/courseFulfillment')
    const email = `free-${randomUUID()}@example.com`
    expect(await grantCourseAccess(payload, { programId, email })).toMatchObject({ isNew: true })
    expect((await accounts(email)).map((user) => user.purchases)).toEqual([[programId]])
  })
})
