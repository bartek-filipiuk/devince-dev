import { after, NextRequest, NextResponse } from 'next/server'
import { getPayload } from 'payload'
import configPromise from '@payload-config'

import { sendPasswordResetEmail } from '@/utilities/brevo'
import { accountEmail } from '@/utilities/customers'
import { errorReason } from '@/utilities/errorReason'
import { notifyEvent } from '@/utilities/notify'
import { clientIp, createRateLimiter, ipKey } from '@/utilities/rateLimit'

export const dynamic = 'force-dynamic'

const WINDOW = { windowMs: 15 * 60_000 }
const perIp = createRateLimiter({ max: 10, ...WINDOW })
const perEmail = createRateLimiter({ max: 3, ...WINDOW })

/**
 * POST /api/password-reset { email, locale } — a set-password link by e-mail.
 *
 * The answer is the same for an address without an account, and it leaves before the
 * account is looked up, so neither the text nor the time says who is a customer.
 * An admin account gets no link: the set-password link lives for days, too long for that role.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { email?: unknown; locale?: unknown } | null
  const email = typeof body?.email === 'string' ? accountEmail(body.email) : ''
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email))
    return NextResponse.json({ error: 'invalid email' }, { status: 400 })
  if (!perIp.check(ipKey(clientIp(req.headers))) || !perEmail.check(email))
    return NextResponse.json({ error: 'too many requests' }, { status: 429 })
  const locale = body?.locale === 'en' ? 'en' : 'pl'

  after(async () => {
    try {
      const payload = await getPayload({ config: configPromise })
      const { docs } = await payload.find({
        collection: 'users',
        where: { email: { equals: email } },
        limit: 1,
        depth: 0,
        overrideAccess: true,
      })
      if (!docs[0] || docs[0].roles?.includes('admin')) return
      const token = (await payload.forgotPassword({
        collection: 'users',
        data: { email },
        disableEmail: true,
      })) as unknown as string
      await sendPasswordResetEmail({ to: email, token, locale })
    } catch (err) {
      console.error('[password-reset] link not sent:', errorReason(err))
      await notifyEvent('email_failed', { kind: 'password-reset', email })
    }
  })
  return NextResponse.json({ ok: true })
}
