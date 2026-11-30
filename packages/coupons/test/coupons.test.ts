import { describe, expect, it } from 'vitest'

import { CouponService, evaluateCoupon, generateCodes, InMemoryRedemptionStore, normalizeCode, validateCoupon, type Cart, type Coupon } from '../src/index.js'

const now = new Date('2026-12-01T12:00:00Z')
const cart: Cart = {
  storeId: 's1',
  deliveryFeeCents: 790,
  lines: [
    { id: 'l1', productId: 'pizza', categoryId: 'food', unitPriceCents: 4990, quantity: 1 },
    { id: 'l2', productId: 'soda', categoryId: 'drinks', unitPriceCents: 799, quantity: 3 }
  ]
} // subtotal 7387
const base = (over: Partial<Coupon> = {}): Coupon => validateCoupon({ id: 'c1', code: 'BEMVINDO10', discount: { type: 'percent', percent: 10 }, active: true, ...over })

describe('evaluateCoupon', () => {
  it('applies a percentage and splits it across lines exactly', () => {
    const r = evaluateCoupon(base(), cart, { now })
    expect(r).toMatchObject({ ok: true, discountCents: 739, deliveryDiscountCents: 0 })
    if (!r.ok) throw new Error()
    expect(r.perLine.reduce((s, l) => s + l.discountCents, 0)).toBe(739)
    expect(r.perLine).toEqual([{ lineId: 'l1', discountCents: 499 }, { lineId: 'l2', discountCents: 240 }])
  })

  it('caps percentages, never discounts more than the eligible amount, and restricts by category', () => {
    expect(evaluateCoupon(base({ discount: { type: 'percent', percent: 50, maxDiscountCents: 2000 } }), cart, { now })).toMatchObject({ discountCents: 2000 })
    expect(evaluateCoupon(base({ discount: { type: 'fixed', amountCents: 99_999 } }), cart, { now })).toMatchObject({ discountCents: 7387 })
    const drinks = evaluateCoupon(base({ categoryIds: ['drinks'], discount: { type: 'percent', percent: 100 } }), cart, { now })
    expect(drinks).toMatchObject({ discountCents: 2397, perLine: [{ lineId: 'l2', discountCents: 2397 }] })
  })

  it('waives the delivery fee', () => {
    expect(evaluateCoupon(base({ discount: { type: 'free_delivery' } }), cart, { now })).toMatchObject({ discountCents: 790, deliveryDiscountCents: 790, perLine: [] })
  })

  it.each([
    [{ active: false }, {}, 'inactive'],
    [{ startsAt: new Date('2026-12-02') }, {}, 'not_started'],
    [{ expiresAt: now }, {}, 'expired'],
    [{ maxRedemptions: 5 }, { usage: { total: 5, byCustomer: 0 } }, 'limit_reached'],
    [{}, { customerId: 'u1', usage: { total: 1, byCustomer: 1 } }, 'customer_limit_reached'],
    [{ firstOrderOnly: true }, { isFirstOrder: false }, 'first_order_only'],
    [{ minSubtotalCents: 10_000 }, {}, 'below_minimum'],
    [{ storeIds: ['s2'] }, {}, 'wrong_store'],
    [{ productIds: ['burger'] }, {}, 'no_eligible_items']
  ])('rejects %j → %s, with a customer-facing message', (over, ctx, reason) => {
    const r = evaluateCoupon(base(over as Partial<Coupon>), cart, { now, ...ctx })
    expect(r).toMatchObject({ ok: false, reason })
    expect(!r.ok && r.message.length > 5).toBe(true)
  })

  it('validates coupon definitions and normalises codes', () => {
    expect(normalizeCode(' bem vindo10 ')).toBe('BEMVINDO10')
    expect(() => base({ discount: { type: 'percent', percent: 120 } })).toThrow(RangeError)
    expect(() => base({ discount: { type: 'fixed', amountCents: 10.5 } })).toThrow(RangeError)
    expect(() => base({ code: 'ab' })).toThrow(RangeError)
  })

  it('generates unambiguous unique codes', () => {
    const codes = generateCodes(500, { prefix: 'black' })
    expect(new Set(codes).size).toBe(500)
    expect(codes.every(c => /^BLACK-[A-HJ-NP-Z2-9]{8}$/.test(c))).toBe(true)
    expect(() => generateCodes(1, { length: 4 })).toThrow(RangeError)
  })
})

describe('CouponService', () => {
  const setup = (coupon: Coupon, clock = { now }) => ({ clock, service: new CouponService({ store: new InMemoryRedemptionStore([coupon]), holdMs: 15 * 60_000, now: () => clock.now }) })

  it('lets only one of two simultaneous checkouts take the last redemption', async () => {
    const { service } = setup(base({ maxRedemptions: 1 }))
    const [a, b] = await Promise.all([service.apply('order-a', 'bemvindo10', cart, { customerId: 'u1' }), service.apply('order-b', 'BEMVINDO10', cart, { customerId: 'u2' })])
    expect([a.ok, b.ok].sort()).toEqual([false, true])
    expect([a, b].find(r => !r.ok)).toMatchObject({ reason: 'limit_reached' })
  })

  it('is idempotent per order and frees the coupon when the order is cancelled', async () => {
    const { service } = setup(base({ maxRedemptions: 1 }))
    expect((await service.apply('o1', 'BEMVINDO10', cart, { customerId: 'u1' })).ok).toBe(true)
    expect((await service.apply('o1', 'BEMVINDO10', cart, { customerId: 'u1' })).ok).toBe(true)
    expect(await service.apply('o2', 'BEMVINDO10', cart, { customerId: 'u2' })).toMatchObject({ ok: false, reason: 'limit_reached' })
    await service.release('o1')
    expect((await service.apply('o2', 'BEMVINDO10', cart, { customerId: 'u2' })).ok).toBe(true)
  })

  it('expires abandoned reservations but keeps confirmed redemptions', async () => {
    const { service, clock } = setup(base({ maxRedemptions: 2 }))
    await service.apply('paid', 'BEMVINDO10', cart, { customerId: 'u1' })
    await service.confirm('paid')
    await service.apply('abandoned', 'BEMVINDO10', cart, { customerId: 'u2' })
    expect(await service.apply('third', 'BEMVINDO10', cart, { customerId: 'u3' })).toMatchObject({ ok: false })
    clock.now = new Date(now.getTime() + 16 * 60_000)
    expect((await service.apply('third', 'BEMVINDO10', cart, { customerId: 'u3' })).ok).toBe(true)
  })

  it('enforces the per-customer limit and reports unknown codes', async () => {
    const { service } = setup(base({ maxPerCustomer: 1 }))
    await service.apply('o1', 'BEMVINDO10', cart, { customerId: 'u1' })
    expect(await service.apply('o2', 'BEMVINDO10', cart, { customerId: 'u1' })).toMatchObject({ ok: false, reason: 'customer_limit_reached' })
    expect(await service.preview('NOPE', cart)).toMatchObject({ ok: false, reason: 'not_found' })
  })
})
