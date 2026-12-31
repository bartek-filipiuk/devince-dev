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
vi.mock('stripe', () => ({
  default: class {
    webhooks = { constructEvent }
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
    vi.stubEnv('DISCORD_WEBHOOK_URL', '')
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

  async function pay(email: string, eventId = `evt_${randomUUID()}`, sessionId = `cs_${randomUUID()}`) {
    constructEvent.mockReturnValueOnce({
      id: eventId,
      type: 'checkout.session.completed',
      data: {
        object: {
          id: sessionId,
          payment_status: 'paid',
          amount_total: 4700,
          currency: 'pln',
          customer_details: { email },
          metadata: { programId: String(programId), expectedCents: '4700', expectedCurrency: 'pln' },
        },
      },
    })
    const { POST } = await import('./route')
    const res = await POST(
      new NextRequest('http://localhost/api/stripe/webhook', { method: 'POST', body: '{}' }),
    )
    return { status: res.status, eventId, sessionId }
  }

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

  it('a free course claimed by a new e-mail creates the account too', async () => {
    const { grantCourseAccess } = await import('@/utilities/courseFulfillment')
    const email = `free-${randomUUID()}@example.com`
    expect(await grantCourseAccess(payload, { programId, email })).toMatchObject({ isNew: true })
    expect((await accounts(email)).map((user) => user.purchases)).toEqual([[programId]])
  })
})
