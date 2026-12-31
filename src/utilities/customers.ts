import { randomBytes } from 'node:crypto'
import type { Payload } from 'payload'

/** The form in which Payload stores an account's e-mail; a lookup must use the same one. */
export const accountEmail = (email: string): string => email.trim().toLowerCase()

/**
 * The buyer's account, created when there is none. The ONE place that creates a customer:
 * - Payload refuses an account without a password, so a new one gets a random password that nobody
 *   knows. The buyer sets their own through the link in the access e-mail.
 * - Stripe passes the e-mail as typed ("Jan@Example.com"). Looked up like that, a returning buyer is
 *   not found, and creating them again fails on every retry.
 */
export async function findOrCreateCustomer(payload: Payload, rawEmail: string) {
  const email = accountEmail(rawEmail)
  const found = await payload.find({
    collection: 'users',
    where: { email: { equals: email } },
    limit: 1,
    overrideAccess: true,
  })
  if (found.docs[0]) return { user: found.docs[0], isNew: false }
  const user = await payload.create({
    collection: 'users',
    data: { email, roles: ['customer'], password: randomBytes(32).toString('hex') } as never,
    overrideAccess: true,
  })
  return { user, isNew: true }
}
