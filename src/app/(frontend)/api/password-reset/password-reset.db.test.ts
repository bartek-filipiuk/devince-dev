import { randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'
import { getPayload, type Payload } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The work leaves the request through `after`; here it is awaited by settle().
const work: Promise<unknown>[] = []
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => void work.push(task()),
}))
const settle = () => Promise.all(work.splice(0))

const url = process.env.TEST_DATABASE_URI

describe.skipIf(!url)('POST /api/password-reset on a real database', () => {
  let payload: Payload
  const mails = vi.fn(async (_url: string, _init: { body: string }) => Response.json({ messageId: 'm' }))
  const mail = () => JSON.parse(mails.mock.calls.at(-1)![1].body) as { to: { email: string }[]; htmlContent: string }

  beforeAll(async () => {
    vi.stubEnv('DATABASE_URI', url)
    vi.stubEnv('PAYLOAD_SECRET', 'test-secret')
    vi.stubEnv('BREVO_API_KEY', 'test')
    vi.stubEnv('DISCORD_WEBHOOK_URL', '')
    payload = await getPayload({ config: (await import('@payload-config')).default })
  }, 60_000)
  beforeEach(() => {
    mails.mockClear()
    vi.stubGlobal('fetch', mails)
  })
  afterAll(async () => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await payload?.destroy()
  })

  const account = async (roles: ('admin' | 'customer')[] = ['customer']) => {
    const email = `reset-${randomUUID()}@example.com`
    await payload.create({ collection: 'users', data: { email, password: 'old-password', roles }, overrideAccess: true })
    return email
  }
  let client = 0
  const ask = async (body: unknown, ip = `198.51.100.${++client}`) => {
    const { POST } = await import('./route')
    const res = await POST(
      new NextRequest('http://localhost/api/password-reset', {
        method: 'POST',
        headers: { 'x-forwarded-for': ip },
        body: JSON.stringify(body),
      }),
    )
    const answer = [res.status, await res.json()]
    await settle()
    return answer
  }

  it('mails a link that sets a new password', async () => {
    const email = await account()
    expect(await ask({ email: ` ${email.toUpperCase()} `, locale: 'en' })).toEqual([200, { ok: true }])
    expect(mail().to).toEqual([{ email }])
    const token = mail().htmlContent.match(/courses\.devince\.dev\/en\/set-password\?token=([0-9a-f]+)/)![1]
    await payload.resetPassword({ collection: 'users', data: { token, password: 'new-password' }, overrideAccess: true })
    const login = await payload.login({ collection: 'users', data: { email, password: 'new-password' } })
    expect(login.user?.email).toBe(email)
    await expect(
      payload.resetPassword({ collection: 'users', data: { token, password: 'again' }, overrideAccess: true }),
    ).rejects.toThrow()
  })

  it('answers the same for an unknown address and an admin, and mails neither', async () => {
    expect(await ask({ email: 'nobody@example.com' })).toEqual([200, { ok: true }])
    expect(await ask({ email: await account(['admin']) })).toEqual([200, { ok: true }])
    expect(mails).not.toHaveBeenCalled()
  })

  it('refuses what is not an address, and a fourth request for the same one', async () => {
    for (const body of [null, {}, { email: { equals: 'x' } }, { email: 'no-at-sign' }, { email: `${'a'.repeat(260)}@b.pl` }])
      expect((await ask(body))[0]).toBe(400)
    const email = await account()
    const statuses = []
    for (let i = 0; i < 4; i++) statuses.push((await ask({ email }))[0])
    expect(statuses).toEqual([200, 200, 200, 429])
    expect(mails).toHaveBeenCalledTimes(3)
  })
})
