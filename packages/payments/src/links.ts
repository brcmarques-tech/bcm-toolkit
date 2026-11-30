import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

import type { PaymentGateway } from './gateway.js'
import { assertCents, type Cents } from './money.js'
import type { SplitShare } from './split.js'
import type { CardPaymentInput, Charge, Customer, PaymentMethod, PixPaymentInput } from './types.js'

export type LinkStatus = 'active' | 'paid' | 'expired' | 'canceled'

export interface PaymentLink {
  id: string
  amountCents: Cents
  description: string
  methods: PaymentMethod[]
  maxInstallments: number
  /** How many successful payments the link accepts. 1 = one-off charge. */
  maxPayments: number
  paymentsCount: number
  expiresAt?: Date
  status: LinkStatus
  split?: SplitShare[]
  metadata?: Record<string, string>
  createdAt: Date
}

/** A charge started from a link. */
export interface LinkAttempt {
  chargeId: string
  method: PaymentMethod
  /** Pix QR code expiry. */
  expiresAt?: Date
  createdAt: Date
}

export type RecordOutcome = 'recorded' | 'duplicate' | 'over_limit'

/** Persistence for links. Implement `recordPayment` as one atomic conditional update. */
export interface LinkStore {
  insert(link: PaymentLink): Promise<void>
  get(id: string): Promise<PaymentLink | undefined>
  setStatus(id: string, status: LinkStatus): Promise<void>
  /** Remember which link a charge came from. Gateways don't always echo metadata back on the charge. */
  addAttempt(linkId: string, attempt: LinkAttempt): Promise<void>
  attempts(linkId: string): Promise<LinkAttempt[]>
  findLinkIdByCharge(chargeId: string): Promise<string | undefined>
  /**
   * Counts a confirmed payment, at most once per charge. Returns 'over_limit'
   * without counting when the link already has maxPayments payments, so the
   * caller can refund the extra one. Marks the link paid when the limit is reached.
   */
  recordPayment(linkId: string, chargeId: string): Promise<{ outcome: RecordOutcome; link?: PaymentLink }>
}

export class InMemoryLinkStore implements LinkStore {
  private readonly links = new Map<string, PaymentLink>()
  private readonly attemptsByLink = new Map<string, LinkAttempt[]>()
  private readonly linkByCharge = new Map<string, string>()
  private readonly counted = new Set<string>()

  async insert(link: PaymentLink) {
    this.links.set(link.id, { ...link })
  }
  async get(id: string) {
    const link = this.links.get(id)
    return link && { ...link }
  }
  async setStatus(id: string, status: LinkStatus) {
    const link = this.links.get(id)
    if (link) link.status = status
  }
  async addAttempt(linkId: string, attempt: LinkAttempt) {
    this.attemptsByLink.set(linkId, [...(this.attemptsByLink.get(linkId) ?? []), attempt])
    this.linkByCharge.set(attempt.chargeId, linkId)
  }
  async attempts(linkId: string) {
    return [...(this.attemptsByLink.get(linkId) ?? [])]
  }
  async findLinkIdByCharge(chargeId: string) {
    return this.linkByCharge.get(chargeId)
  }
  async recordPayment(linkId: string, chargeId: string) {
    const link = this.links.get(linkId)
    if (!link) return { outcome: 'over_limit' as const }
    if (this.counted.has(chargeId)) return { outcome: 'duplicate' as const, link: { ...link } }
    if (link.paymentsCount >= link.maxPayments) return { outcome: 'over_limit' as const, link: { ...link } }
    this.counted.add(chargeId)
    link.paymentsCount += 1
    if (link.paymentsCount >= link.maxPayments) link.status = 'paid'
    return { outcome: 'recorded' as const, link: { ...link } }
  }
}

export interface CreateLinkInput {
  amountCents: Cents
  description: string
  methods?: PaymentMethod[]
  maxInstallments?: number
  maxPayments?: number
  expiresAt?: Date
  split?: SplitShare[]
  metadata?: Record<string, string>
}

export class LinkError extends Error {
  constructor(readonly reason: 'invalid_token' | 'not_found' | 'expired' | 'already_paid' | 'canceled' | 'method_not_allowed' | 'too_many_installments') {
    super(`payment link ${reason.replace(/_/g, ' ')}`)
    this.name = 'LinkError'
  }
}

export type LinkChargeResult =
  /** The payment was counted against the link. */
  | { outcome: 'recorded'; link: PaymentLink }
  /** Already counted (redelivered webhook). */
  | { outcome: 'duplicate'; link: PaymentLink }
  /** The link was already fully paid; this charge was refunded automatically. */
  | { outcome: 'over_limit_refunded'; link?: PaymentLink; refund: Charge }
  /** Not paid (yet): nothing to do. */
  | { outcome: 'not_paid' }
  /** The charge didn't come from a payment link. */
  | { outcome: 'not_a_link_charge' }

export interface PaymentLinksOptions {
  gateway: PaymentGateway
  store: LinkStore
  /** At least 32 random bytes. Rotating it invalidates every link already sent. */
  secret: string
  /** Builds the public URL from the token, e.g. t => `https://pay.example.com/l/${t}`. */
  urlFor?: (token: string) => string
  now?: () => Date
}

const LINK_METADATA_KEY = 'payment_link_id'

/**
 * Payment links you own, independent of any gateway's hosted checkout:
 * your page, your branding, any gateway behind it. The token in the URL is
 * the link id plus an HMAC, so ids can't be guessed or enumerated and a
 * leaked database id alone can't be turned into a valid link.
 *
 * Double payment is handled on both ends: an unexpired, still-pending Pix
 * QR code is reused instead of creating a second one, and any payment that
 * lands after the link is already fully paid is refunded automatically.
 */
export class PaymentLinks {
  private readonly now: () => Date

  constructor(private readonly options: PaymentLinksOptions) {
    if (Buffer.byteLength(options.secret) < 32) throw new RangeError('link secret must be at least 32 bytes')
    this.now = options.now ?? (() => new Date())
  }

  async create(input: CreateLinkInput): Promise<{ link: PaymentLink; token: string; url?: string }> {
    assertCents(input.amountCents)
    if (input.amountCents <= 0) throw new RangeError('amount must be positive')
    if (input.split) {
      const total = input.split.reduce((s, share) => s + share.amountCents, 0)
      if (total !== input.amountCents) throw new RangeError(`split adds up to ${total}, link amount is ${input.amountCents}`)
    }
    const link: PaymentLink = {
      id: randomBytes(12).toString('base64url'),
      amountCents: input.amountCents,
      description: input.description,
      methods: input.methods ?? ['pix', 'card'],
      maxInstallments: input.maxInstallments ?? 1,
      maxPayments: input.maxPayments ?? 1,
      paymentsCount: 0,
      expiresAt: input.expiresAt,
      status: 'active',
      split: input.split,
      metadata: input.metadata,
      createdAt: this.now()
    }
    await this.options.store.insert(link)
    const token = this.sign(link.id)
    return { link, token, url: this.options.urlFor?.(token) }
  }

  /** Validates the token and returns the link if it can still be paid. */
  async open(token: string): Promise<PaymentLink> {
    const id = this.verify(token)
    const link = await this.options.store.get(id)
    if (!link) throw new LinkError('not_found')
    if (link.status === 'paid') throw new LinkError('already_paid')
    if (link.status === 'canceled') throw new LinkError('canceled')
    if (link.status === 'expired' || (link.expiresAt && link.expiresAt <= this.now())) {
      if (link.status !== 'expired') await this.options.store.setStatus(id, 'expired')
      throw new LinkError('expired')
    }
    return link
  }

  /** Starts a payment for a link. The amount always comes from the stored link, never from the client. */
  async pay(token: string, input: { customer: Customer; payment: CardPaymentInput | PixPaymentInput }): Promise<Charge> {
    const { gateway, store } = this.options
    const link = await this.open(token)
    if (!link.methods.includes(input.payment.method)) throw new LinkError('method_not_allowed')
    if (input.payment.method === 'card' && (input.payment.installments ?? 1) > link.maxInstallments) {
      throw new LinkError('too_many_installments')
    }

    // Single-use links: hand back the QR code already issued instead of opening a second way to pay.
    if (input.payment.method === 'pix' && link.maxPayments === 1) {
      const reusable = await this.pendingPix(link.id)
      if (reusable) return reusable
    }

    const charge = await gateway.createCharge({
      reference: `${link.id}-${randomBytes(6).toString('hex')}`,
      customer: input.customer,
      items: [{ description: link.description, amountCents: link.amountCents, quantity: 1, code: link.id }],
      payment: input.payment,
      split: link.split,
      metadata: { ...link.metadata, [LINK_METADATA_KEY]: link.id }
    })
    await store.addAttempt(link.id, {
      chargeId: charge.id,
      method: charge.method,
      expiresAt: charge.pix?.expiresAt,
      createdAt: this.now()
    })

    // Card payments usually settle synchronously.
    if (charge.status === 'paid') {
      const result = await this.handleCharge(charge)
      if (result.outcome === 'over_limit_refunded') throw new LinkError('already_paid')
    }
    return charge
  }

  /**
   * Call from your webhook handler with the confirmed charge. Counts the
   * payment against its link; a payment beyond the link's limit is refunded.
   */
  async handleCharge(charge: Charge): Promise<LinkChargeResult> {
    const { store, gateway } = this.options
    const linkId = (await store.findLinkIdByCharge(charge.id)) ?? charge.metadata?.[LINK_METADATA_KEY]
    if (!linkId) return { outcome: 'not_a_link_charge' }
    if (charge.status !== 'paid') return { outcome: 'not_paid' }

    const result = await store.recordPayment(linkId, charge.id)
    if (result.outcome === 'over_limit') {
      const refund = await gateway.refund(charge.id)
      return { outcome: 'over_limit_refunded', link: result.link, refund }
    }
    return { outcome: result.outcome, link: result.link! }
  }

  async cancel(token: string): Promise<void> {
    await this.options.store.setStatus(this.verify(token), 'canceled')
  }

  private async pendingPix(linkId: string): Promise<Charge | undefined> {
    const now = this.now()
    const candidates = (await this.options.store.attempts(linkId))
      .filter(a => a.method === 'pix' && a.expiresAt && a.expiresAt > now)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    for (const attempt of candidates) {
      const charge = await this.options.gateway.getCharge(attempt.chargeId)
      if (charge.status === 'pending') return charge
    }
    return undefined
  }

  private signature(id: string): string {
    return createHmac('sha256', this.options.secret).update(`link:${id}`).digest('base64url').slice(0, 32)
  }

  private sign(id: string): string {
    return `${id}.${this.signature(id)}`
  }

  private verify(token: string): string {
    const [id, sig] = token.split('.')
    if (!id || !sig) throw new LinkError('invalid_token')
    const expected = Buffer.from(this.signature(id))
    const given = Buffer.from(sig)
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new LinkError('invalid_token')
    return id
  }
}
