/**
 * Apps on a real database: who gets a link, how often it works, and that a failed free claim can be
 * repeated. Runs with TEST_DATABASE_URI (see webhook.db.test.ts); CI does.
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import type { Payload } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const sendDownloadLinkEmail = vi.fn(async (_args: { to: string; link: string }) => 'm1')
const sendProductUpdateEmail = vi.fn(async (_args: { to: string; link: string }) => 'm2')
vi.mock('@/utilities/brevo', async (original) => ({
  ...(await original<typeof import('@/utilities/brevo')>()),
  sendDownloadLinkEmail,
  sendProductUpdateEmail,
}))
const notifyEvent = vi.fn(async () => {})
vi.mock('@/utilities/notify', () => ({ notifyEvent }))

const DB = process.env.TEST_DATABASE_URI

describe.skipIf(!DB)('apps, real database', () => {
  let payload: Payload
  let product: number
  const slug = `app-${randomUUID()}`
  const mail = (name: string) => `${name}-${slug}@example.com`
  const grantsOf = async (email: string) =>
    (await payload.find({ collection: 'download-grants', where: { email: { equals: email } }, overrideAccess: true })).docs

  beforeAll(async () => {
    vi.stubEnv('DATABASE_URI', DB)
    vi.stubEnv('PAYLOAD_SECRET', 'test-only-not-a-secret')
    vi.stubEnv('DOWNLOAD_TOKEN_SECRET', 'test-only')
    vi.stubEnv('CLAIM_TOKEN_SECRET', 'test-only')
    const { getPayload } = await import('payload')
    payload = await getPayload({ config: (await import('@payload-config')).default })
    const doc = await payload.create({
      collection: 'products',
      overrideAccess: true,
      context: { disableRevalidate: true },
      data: { title: slug, slug, priceCents: 4900, currency: 'pln', _status: 'draft' } as never,
    })
    product = doc.id
  }, 60_000)
  beforeEach(() => vi.clearAllMocks())
  afterAll(async () => {
    await payload?.destroy()
    vi.unstubAllEnvs()
  })

  it('a new version goes to every buyer once, with a working link, and not to a refunded one', async () => {
    const { createDownloadGrant } = await import('@/utilities/appsFulfillment')
    const { countProductBuyers, notifyProductBuyers } = await import('@/utilities/notifyBuyers')
    const buyers = { kept: null, free: undefined, refunded: 4900, partly: 1000 }
    for (const [name, refundedAmount] of Object.entries(buyers)) {
      await createDownloadGrant(payload, { productId: product, email: mail(name) })
      if (refundedAmount !== undefined)
        await payload.create({
          collection: 'orders',
          overrideAccess: true,
          data: {
            stripeSessionId: `cs_${randomUUID()}`,
            surface: 'apps',
            item: slug,
            email: mail(name),
            amountPaid: 4900,
            ...(refundedAmount ? { refundedAmount, refundedAt: new Date().toISOString() } : {}),
          },
        })
    }
    // The panel passes the id of its address, a string.
    expect(await countProductBuyers(payload, String(product))).toBe(3)
    expect(await notifyProductBuyers(payload, String(product))).toEqual({ buyers: 3, notified: 3, failed: 0 })
    expect(sendProductUpdateEmail.mock.calls.map(([args]) => args.to).sort()).toEqual(['free', 'kept', 'partly'].map(mail).sort())
    const sent = (await grantsOf(mail('kept'))).find((grant) => grant.emailStatus === 'sent')
    expect([sent?.maxUses, sent?.uses]).toEqual([20, 0])
  })

  it('a failed free claim leaves the link good; a used one stays used; a second claim is a new link', async () => {
    const { signClaim } = await import('@/utilities/claimToken')
    const { confirmClaim } = await import('@/utilities/confirmClaim')
    const claim = { kind: 'app', itemId: String(product), email: mail('claim') } as const
    const link = signClaim(claim)
    vi.stubEnv('DOWNLOAD_TOKEN_SECRET', '')
    expect(await confirmClaim(payload, link)).toEqual({ status: 'failed' })
    vi.stubEnv('DOWNLOAD_TOKEN_SECRET', 'test-only')
    expect(await confirmClaim(payload, link)).toEqual({ status: 'granted', kind: 'app' })
    expect(await confirmClaim(payload, link)).toEqual({ status: 'used' })
    expect(await confirmClaim(payload, signClaim(claim))).toEqual({ status: 'granted', kind: 'app' })
    expect(await grantsOf(mail('claim'))).toHaveLength(2)
  })

  it('counts a download that was served: not a HEAD request, not a missing file', async () => {
    const { createDownloadGrant } = await import('@/utilities/appsFulfillment')
    const { GET } = await import('@/app/(frontend)/api/apps/download/[token]/route')
    const asset = await payload.create({
      collection: 'app-assets',
      overrideAccess: true,
      data: {} as never,
      file: { data: Buffer.from('text'), mimetype: 'text/plain', name: `${slug}.txt`, size: 4 },
    })
    await payload.update({
      collection: 'products',
      id: product,
      overrideAccess: true,
      context: { disableRevalidate: true },
      data: { downloadFiles: [asset.id] } as never,
    })
    const token = await createDownloadGrant(payload, { productId: product, email: mail('download') })
    const ask = (method: string) =>
      GET(new Request(`http://localhost/api/apps/download/${token}`, { method }), { params: Promise.resolve({ token }) })
    const uses = async () => (await grantsOf(mail('download')))[0].uses
    expect([(await ask('HEAD')).status, await uses()]).toEqual([200, 0])
    expect([(await ask('GET')).status, await uses()]).toEqual([200, 1])
    const read = vi.spyOn(fs, 'readFile').mockRejectedValueOnce(new Error('ENOENT'))
    expect([(await ask('GET')).status, await uses()]).toEqual([404, 1])
    read.mockRestore()
    await payload.delete({ collection: 'app-assets', id: asset.id, overrideAccess: true })
  })
})
