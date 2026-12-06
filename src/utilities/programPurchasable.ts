import type { Program } from '@/payload-types'

// The one answer to "can this course be bought right now?", shared by
// /api/courses/checkout and every buy button so the UI never offers what the
// server would refuse. Paid + not closed + a way to price the line item
// (a Stripe Price ID or a numeric priceCents).
export function isProgramPurchasable(
  program: Pick<Program, 'pricing' | 'salesClosed' | 'stripePriceId' | 'priceCents'>,
): boolean {
  if (program.pricing !== 'paid' || program.salesClosed) return false
  return !!program.stripePriceId || typeof program.priceCents === 'number'
}
