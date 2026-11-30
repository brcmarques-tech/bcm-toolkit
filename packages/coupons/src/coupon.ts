import { randomInt } from 'node:crypto'

export type Discount =
  | { type: 'percent'; percent: number; maxDiscountCents?: number }
  | { type: 'fixed'; amountCents: number }
  | { type: 'free_delivery' }

export interface Coupon {
  id: string
  /** Normalised: upper case, no spaces. */
  code: string
  discount: Discount
  active: boolean
  startsAt?: Date
  expiresAt?: Date
  /** Total redemptions allowed. Undefined = unlimited. */
  maxRedemptions?: number
  /** Per customer. Default 1. */
  maxPerCustomer?: number
  minSubtotalCents?: number
  firstOrderOnly?: boolean
  /** Restrict to stores, products or categories. Empty or undefined = everything. */
  storeIds?: string[]
  productIds?: string[]
  categoryIds?: string[]
}

export interface CartLine {
  id: string
  productId: string
  categoryId?: string
  unitPriceCents: number
  quantity: number
}

export interface Cart {
  storeId?: string
  lines: CartLine[]
  deliveryFeeCents?: number
}

export interface EvaluationContext {
  now: Date
  customerId?: string
  isFirstOrder?: boolean
  /** Confirmed + reserved redemptions, from the RedemptionStore. */
  usage?: { total: number; byCustomer: number }
}

export type RejectionReason =
  | 'inactive'
  | 'not_started'
  | 'expired'
  | 'limit_reached'
  | 'customer_limit_reached'
  | 'first_order_only'
  | 'below_minimum'
  | 'wrong_store'
  | 'no_eligible_items'

export type Evaluation =
  | {
      ok: true
      discountCents: number
      /** Discount per cart line, summing to the item part of the discount. Needed for partial refunds and invoices. */
      perLine: Array<{ lineId: string; discountCents: number }>
      /** Part of the discount that waives the delivery fee. */
      deliveryDiscountCents: number
    }
  | { ok: false; reason: RejectionReason; message: string }

const brl = (c: number) => `R$ ${(c / 100).toFixed(2).replace('.', ',')}`

const MESSAGES: Record<RejectionReason, (c: Coupon) => string> = {
  inactive: () => 'Este cupom não está ativo.',
  not_started: () => 'Este cupom ainda não está valendo.',
  expired: () => 'Este cupom expirou.',
  limit_reached: () => 'Este cupom atingiu o limite de usos.',
  customer_limit_reached: () => 'Você já usou este cupom.',
  first_order_only: () => 'Este cupom é válido só na primeira compra.',
  below_minimum: c => `Pedido mínimo de ${brl(c.minSubtotalCents ?? 0)} para este cupom.`,
  wrong_store: () => 'Este cupom não vale nesta loja.',
  no_eligible_items: () => 'Nenhum item do carrinho participa desta promoção.'
}

export const normalizeCode = (code: string) => code.trim().toUpperCase().replace(/\s+/g, '')

function int(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${label} must be a non-negative integer of cents`)
  return value
}

export function validateCoupon(coupon: Coupon): Coupon {
  if (!/^[A-Z0-9_-]{3,40}$/.test(coupon.code)) throw new RangeError('code must be 3-40 characters: letters, digits, "-" or "_"')
  const d = coupon.discount
  if (d.type === 'percent') {
    if (!(d.percent > 0 && d.percent <= 100)) throw new RangeError('percent must be in (0, 100]')
    if (d.maxDiscountCents !== undefined) int(d.maxDiscountCents, 'maxDiscountCents')
  }
  if (d.type === 'fixed' && int(d.amountCents, 'amountCents') === 0) throw new RangeError('amountCents must be positive')
  if (coupon.minSubtotalCents !== undefined) int(coupon.minSubtotalCents, 'minSubtotalCents')
  if (coupon.startsAt && coupon.expiresAt && coupon.startsAt >= coupon.expiresAt) throw new RangeError('startsAt must be before expiresAt')
  return coupon
}

/** Splits `total` across `weights` exactly (largest remainder), so per-line amounts always add up. */
function allocate(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0)
  if (sum === 0) return weights.map(() => 0)
  const exact = weights.map(w => (total * w) / sum)
  const parts = exact.map(Math.floor)
  let left = total - parts.reduce((a, b) => a + b, 0)
  const order = exact.map((v, i) => ({ i, f: v - Math.floor(v) })).sort((a, b) => b.f - a.f || a.i - b.i)
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) parts[order[k]!.i]! += 1
  return parts
}

/**
 * Pure evaluation: is this coupon valid for this cart right now, and how
 * much does it take off? Percentages apply to eligible items only; the
 * discount never exceeds what it applies to.
 */
export function evaluateCoupon(coupon: Coupon, cart: Cart, ctx: EvaluationContext): Evaluation {
  const reject = (reason: RejectionReason): Evaluation => ({ ok: false, reason, message: MESSAGES[reason](coupon) })
  if (!coupon.active) return reject('inactive')
  if (coupon.startsAt && ctx.now < coupon.startsAt) return reject('not_started')
  if (coupon.expiresAt && ctx.now >= coupon.expiresAt) return reject('expired')
  if (coupon.maxRedemptions !== undefined && (ctx.usage?.total ?? 0) >= coupon.maxRedemptions) return reject('limit_reached')
  if (ctx.customerId && (ctx.usage?.byCustomer ?? 0) >= (coupon.maxPerCustomer ?? 1)) return reject('customer_limit_reached')
  if (coupon.firstOrderOnly && !ctx.isFirstOrder) return reject('first_order_only')
  if (coupon.storeIds?.length && (!cart.storeId || !coupon.storeIds.includes(cart.storeId))) return reject('wrong_store')

  for (const l of cart.lines) {
    int(l.unitPriceCents, 'unitPriceCents')
    if (!Number.isSafeInteger(l.quantity) || l.quantity <= 0) throw new RangeError('quantity must be a positive integer')
  }
  const subtotal = cart.lines.reduce((s, l) => s + l.unitPriceCents * l.quantity, 0)
  if (coupon.minSubtotalCents && subtotal < coupon.minSubtotalCents) return reject('below_minimum')

  const restricted = !!(coupon.productIds?.length || coupon.categoryIds?.length)
  const eligible = cart.lines.filter(
    l => !restricted || coupon.productIds?.includes(l.productId) || (l.categoryId !== undefined && coupon.categoryIds?.includes(l.categoryId))
  )
  const d = coupon.discount

  if (d.type === 'free_delivery') {
    const fee = int(cart.deliveryFeeCents ?? 0, 'deliveryFeeCents')
    return { ok: true, discountCents: fee, perLine: [], deliveryDiscountCents: fee }
  }
  if (!eligible.length) return reject('no_eligible_items')

  const base = eligible.reduce((s, l) => s + l.unitPriceCents * l.quantity, 0)
  let discount = d.type === 'percent' ? Math.round((base * d.percent) / 100) : d.amountCents
  if (d.type === 'percent' && d.maxDiscountCents !== undefined) discount = Math.min(discount, d.maxDiscountCents)
  discount = Math.min(discount, base)

  const shares = allocate(discount, eligible.map(l => l.unitPriceCents * l.quantity))
  return {
    ok: true,
    discountCents: discount,
    perLine: eligible.map((l, i) => ({ lineId: l.id, discountCents: shares[i]! })),
    deliveryDiscountCents: 0
  }
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // no 0/O, 1/I

/** Unique, hard-to-guess codes for one-off campaigns ("BLACK-7KQ2MX"). */
export function generateCodes(count: number, options: { length?: number; prefix?: string } = {}): string[] {
  const length = options.length ?? 8
  if (length < 6) throw new RangeError('codes shorter than 6 characters are easy to guess')
  const codes = new Set<string>()
  while (codes.size < count) {
    let s = ''
    for (let i = 0; i < length; i++) s += ALPHABET[randomInt(ALPHABET.length)]
    codes.add(options.prefix ? `${normalizeCode(options.prefix)}-${s}` : s)
  }
  return [...codes]
}
