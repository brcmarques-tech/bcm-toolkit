import { evaluateCoupon, normalizeCode, type Cart, type Coupon, type Evaluation } from './coupon.js'

export type ReserveResult = 'reserved' | 'limit_reached' | 'customer_limit_reached'

/**
 * Redemption bookkeeping. `reserve` must check the limits and record the
 * reservation atomically (one transaction, or a conditional insert), which
 * is what stops two simultaneous checkouts from both using the last coupon.
 */
export interface RedemptionStore {
  findCoupon(code: string): Promise<Coupon | undefined>
  /** Live redemptions; `excludeOrderId` leaves out that order's own reservation (re-pricing the same order). */
  usage(couponId: string, customerId: string | undefined, now: Date, excludeOrderId?: string): Promise<{ total: number; byCustomer: number }>
  reserve(input: { coupon: Coupon; orderId: string; customerId?: string; discountCents: number; now: Date; holdUntil: Date }): Promise<ReserveResult>
  /** The order was paid: the reservation becomes a redemption. */
  confirm(orderId: string): Promise<void>
  /** The order was cancelled, rejected or expired: the coupon becomes available again. */
  release(orderId: string): Promise<void>
}

interface Entry {
  couponId: string
  orderId: string
  customerId?: string
  discountCents: number
  status: 'reserved' | 'confirmed'
  holdUntil: Date
}

export class InMemoryRedemptionStore implements RedemptionStore {
  private coupons = new Map<string, Coupon>()
  private entries = new Map<string, Entry>()

  constructor(coupons: Coupon[] = []) {
    for (const c of coupons) this.coupons.set(c.code, c)
  }
  async findCoupon(code: string) {
    return this.coupons.get(code)
  }
  private live(couponId: string, now: Date) {
    // Reservations past their hold time no longer count: abandoned checkouts free the coupon by themselves.
    return [...this.entries.values()].filter(e => e.couponId === couponId && (e.status === 'confirmed' || e.holdUntil > now))
  }
  async usage(couponId: string, customerId: string | undefined, now: Date, excludeOrderId?: string) {
    const live = this.live(couponId, now).filter(e => e.orderId !== excludeOrderId)
    return { total: live.length, byCustomer: customerId ? live.filter(e => e.customerId === customerId).length : 0 }
  }
  // Synchronous body: in this single-threaded store the check and the write cannot interleave.
  async reserve(input: { coupon: Coupon; orderId: string; customerId?: string; discountCents: number; now: Date; holdUntil: Date }): Promise<ReserveResult> {
    const existing = this.entries.get(input.orderId)
    if (existing && existing.couponId === input.coupon.id) return 'reserved'
    const live = this.live(input.coupon.id, input.now).filter(e => e.orderId !== input.orderId)
    if (input.coupon.maxRedemptions !== undefined && live.length >= input.coupon.maxRedemptions) return 'limit_reached'
    if (input.customerId && live.filter(e => e.customerId === input.customerId).length >= (input.coupon.maxPerCustomer ?? 1)) return 'customer_limit_reached'
    this.entries.set(input.orderId, { couponId: input.coupon.id, orderId: input.orderId, customerId: input.customerId, discountCents: input.discountCents, status: 'reserved', holdUntil: input.holdUntil })
    return 'reserved'
  }
  async confirm(orderId: string) {
    const e = this.entries.get(orderId)
    if (!e) throw new Error(`no coupon reservation for order ${orderId}`)
    e.status = 'confirmed'
  }
  async release(orderId: string) {
    this.entries.delete(orderId)
  }
}

export type ApplyResult = (Evaluation & { ok: true; coupon: Coupon }) | (Evaluation & { ok: false }) | { ok: false; reason: 'not_found'; message: string }

/**
 * Checkout flow: look up the code, evaluate it against the cart, then
 * reserve a redemption for the order. Confirm when the order is paid and
 * release when it is cancelled; unpaid reservations expire after `holdMs`.
 */
export class CouponService {
  constructor(private readonly options: { store: RedemptionStore; holdMs?: number; now?: () => Date }) {}

  private now() {
    return this.options.now?.() ?? new Date()
  }

  /** Price the cart without reserving anything (e.g. while the customer is still typing). */
  async preview(code: string, cart: Cart, ctx: { customerId?: string; isFirstOrder?: boolean; orderId?: string } = {}): Promise<ApplyResult> {
    const coupon = await this.options.store.findCoupon(normalizeCode(code))
    if (!coupon) return { ok: false, reason: 'not_found', message: 'Cupom não encontrado.' }
    const now = this.now()
    const usage = await this.options.store.usage(coupon.id, ctx.customerId, now, ctx.orderId)
    const result = evaluateCoupon(coupon, cart, { now, usage, customerId: ctx.customerId, isFirstOrder: ctx.isFirstOrder })
    return result.ok ? { ...result, coupon } : result
  }

  /** Evaluate and reserve for an order. Idempotent per order id. */
  async apply(orderId: string, code: string, cart: Cart, ctx: { customerId?: string; isFirstOrder?: boolean } = {}): Promise<ApplyResult> {
    const preview = await this.preview(code, cart, { ...ctx, orderId })
    if (!preview.ok) return preview
    const now = this.now()
    const outcome = await this.options.store.reserve({
      coupon: preview.coupon,
      orderId,
      customerId: ctx.customerId,
      discountCents: preview.discountCents,
      now,
      holdUntil: new Date(now.getTime() + (this.options.holdMs ?? 30 * 60_000))
    })
    if (outcome === 'reserved') return preview
    return { ok: false, reason: outcome, message: outcome === 'limit_reached' ? 'Este cupom atingiu o limite de usos.' : 'Você já usou este cupom.' }
  }

  confirm(orderId: string) {
    return this.options.store.confirm(orderId)
  }

  release(orderId: string) {
    return this.options.store.release(orderId)
  }
}
