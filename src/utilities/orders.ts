import type { Payload } from 'payload'
import type { Order } from '@/payload-types'
import type { OrderSource } from './orderSource'

type OrderInput = {
  stripeSessionId: string
  surface: 'courses' | 'apps' | 'ndqs'
  item?: string
  title?: string
  email: string
  amountPaid?: number
  currency?: string
} & OrderSource

const find = (payload: Payload, stripeSessionId: string) =>
  payload.find({
    collection: 'orders',
    where: { stripeSessionId: { equals: stripeSessionId } },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  })

/**
 * Ledger write after a grant. NEVER throws and never runs inside the grant's
 * transaction. Returns false only when this session is already recorded (a
 * re-delivered or second checkout event), so callers can skip duplicate emails.
 * Any other failure returns true: better a duplicate email than a lost one.
 * ponytail: find-then-create, the unique index catches the rare concurrent pair.
 */
export async function recordOrder(payload: Payload, data: OrderInput): Promise<boolean> {
  try {
    if ((await find(payload, data.stripeSessionId)).docs.length > 0) return false
    await payload.create({ collection: 'orders', data, overrideAccess: true })
    return true
  } catch (err) {
    try {
      if ((await find(payload, data.stripeSessionId)).docs.length > 0) return false
    } catch {
      /* fall through */
    }
    console.error(`[orders] could not record ${data.stripeSessionId} (grant unaffected):`, err)
    return true
  }
}

/** All the money went back; a partial refund leaves the purchase in place. */
export const isRefunded = (order: Pick<Order, 'refundedAt' | 'refundedAmount' | 'amountPaid'>) =>
  !!order.refundedAt && (order.refundedAmount ?? 0) >= (order.amountPaid ?? 0)

/**
 * Slugs this buyer has paid for in orders other than `exceptSessionId` and not got fully refunded
 * (an order bump is stored as "main+bump"). A refund of one purchase must not take away what another paid for.
 */
export async function paidItems(
  payload: Payload,
  surface: 'courses' | 'apps',
  email: string,
  exceptSessionId: string,
): Promise<Set<string>> {
  const { docs } = await payload.find({
    collection: 'orders',
    where: {
      and: [
        { email: { in: [...new Set([email, email.trim().toLowerCase()])] } },
        { surface: { equals: surface } },
        { stripeSessionId: { not_equals: exceptSessionId } },
      ],
    },
    limit: 200,
    depth: 0,
    overrideAccess: true,
  })
  return new Set(
    docs
      .filter((order) => !isRefunded(order))
      .flatMap((order) => order.item?.split('+') ?? []),
  )
}

/** Refund stamp on the ledger row. Never throws. */
export async function markOrderRefunded(
  payload: Payload,
  stripeSessionId: string,
  refundedAmount: number,
) {
  try {
    const row = (await find(payload, stripeSessionId)).docs[0]
    if (!row) return
    await payload.update({
      collection: 'orders',
      id: row.id,
      data: { refundedAt: new Date().toISOString(), refundedAmount },
      overrideAccess: true,
    })
  } catch (err) {
    console.error(`[orders] could not mark refund on ${stripeSessionId}:`, err)
  }
}
