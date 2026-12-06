import { describe, expect, it } from 'vitest'
import { isProgramPurchasable } from './programPurchasable'

describe('isProgramPurchasable', () => {
  const paid = { pricing: 'paid' as const, priceCents: 24900, stripePriceId: null, salesClosed: false }

  it('allows a paid program with a price', () => {
    expect(isProgramPurchasable(paid)).toBe(true)
    expect(isProgramPurchasable({ ...paid, priceCents: null, stripePriceId: 'price_1' })).toBe(true)
  })

  it('refuses a closed edition even though it still has a price', () => {
    expect(isProgramPurchasable({ ...paid, salesClosed: true })).toBe(false)
    expect(isProgramPurchasable({ ...paid, salesClosed: true, stripePriceId: 'price_1' })).toBe(false)
  })

  it('refuses free programs and paid programs without any price', () => {
    expect(isProgramPurchasable({ ...paid, pricing: 'free' })).toBe(false)
    expect(isProgramPurchasable({ ...paid, priceCents: null, stripePriceId: '' })).toBe(false)
  })

  it('treats a missing flag (rows from before the migration) as open', () => {
    expect(isProgramPurchasable({ ...paid, salesClosed: null })).toBe(true)
  })
})
