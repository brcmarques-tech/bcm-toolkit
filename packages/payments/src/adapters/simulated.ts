import { randomBytes, timingSafeEqual } from 'node:crypto'

import { PaymentError, type PaymentGateway } from '../gateway.js'
import type { Cents } from '../money.js'
import type { Charge, ChargeRequest, GatewayEvent, Subscription, SubscriptionRequest, WebhookRequest } from '../types.js'

const HEADER = 'x-simulated-secret'

/**
 * Offline gateway for development, demos and tests. Behaviour is driven by
 * the card token:
 *   tok_decline → declined   tok_unavailable → gateway outage   anything else → approved
 * Pix charges stay pending until you call `simulatePixPayment`, which
 * returns the webhook request a real gateway would send.
 */
export class SimulatedGateway implements PaymentGateway {
  readonly name = 'simulated'
  private readonly charges = new Map<string, Charge>()
  private readonly subscriptions = new Map<string, Subscription>()
  private sequence = 0

  constructor(private readonly options: { webhookSecret: string; now?: () => Date }) {}

  async createCharge(request: ChargeRequest): Promise<Charge> {
    const amountCents = request.items.reduce((s, i) => s + i.amountCents * i.quantity, 0)
    const base: Charge = {
      id: `ch_sim_${++this.sequence}`,
      orderId: `or_sim_${this.sequence}`,
      reference: request.reference,
      method: request.payment.method,
      status: 'pending',
      amountCents,
      paidCents: 0,
      refundedCents: 0,
      metadata: request.metadata
    }
    if (request.payment.method === 'pix') {
      const now = this.options.now?.() ?? new Date()
      base.pix = {
        qrCode: `00020126SIMULATED${randomBytes(8).toString('hex')}5204000053039865802BR`,
        expiresAt: new Date(now.getTime() + (request.payment.expiresInSeconds ?? 1800) * 1000)
      }
    } else {
      const token = request.payment.cardToken ?? request.payment.cardId
      if (token === 'tok_unavailable') throw new PaymentError('unavailable', 'simulated outage')
      if (token === 'tok_decline') {
        const declined = { ...base, status: 'failed' as const, failureReason: 'Insufficient funds (simulated)' }
        this.charges.set(declined.id, declined)
        throw new PaymentError('declined', declined.failureReason, { charge: declined })
      }
      Object.assign(base, request.payment.capture === false ? { status: 'authorized' } : { status: 'paid', paidCents: amountCents })
    }
    this.charges.set(base.id, base)
    return { ...base }
  }

  async getCharge(chargeId: string): Promise<Charge> {
    const charge = this.charges.get(chargeId)
    if (!charge) throw new PaymentError('invalid_request', `charge ${chargeId} not found`, { status: 404 })
    return { ...charge }
  }

  async capture(chargeId: string, options: { amountCents?: Cents } = {}): Promise<Charge> {
    const charge = this.mutable(chargeId)
    if (charge.status !== 'authorized') throw new PaymentError('invalid_request', `cannot capture a ${charge.status} charge`)
    charge.status = 'paid'
    charge.paidCents = options.amountCents ?? charge.amountCents
    return { ...charge }
  }

  async refund(chargeId: string, amountCents?: Cents): Promise<Charge> {
    const charge = this.mutable(chargeId)
    if (charge.status === 'authorized' || charge.status === 'pending') {
      charge.status = 'canceled'
      return { ...charge }
    }
    const amount = amountCents ?? charge.paidCents - charge.refundedCents
    if (amount <= 0 || charge.refundedCents + amount > charge.paidCents) {
      throw new PaymentError('invalid_request', 'refund exceeds the paid amount')
    }
    charge.refundedCents += amount
    charge.status = charge.refundedCents === charge.paidCents ? 'refunded' : 'partially_refunded'
    return { ...charge }
  }

  async createSubscription(_request: SubscriptionRequest): Promise<Subscription> {
    const sub: Subscription = { id: `sub_sim_${++this.sequence}`, status: 'active' }
    this.subscriptions.set(sub.id, sub)
    return { ...sub }
  }

  async cancelSubscription(subscriptionId: string): Promise<void> {
    const sub = this.subscriptions.get(subscriptionId)
    if (sub) sub.status = 'canceled'
  }

  /** Marks a Pix charge paid and returns the webhook the gateway would deliver. */
  simulatePixPayment(chargeId: string): WebhookRequest {
    const charge = this.mutable(chargeId)
    if (charge.method !== 'pix' || charge.status !== 'pending') throw new Error(`charge ${chargeId} is not a pending Pix charge`)
    charge.status = 'paid'
    charge.paidCents = charge.amountCents
    return this.webhook('charge.paid', charge)
  }

  /** Builds a webhook for the charge's current state, e.g. to test duplicate deliveries. */
  webhook(type: string, charge: Charge): WebhookRequest {
    return {
      headers: { [HEADER]: this.options.webhookSecret },
      body: { id: `evt_sim_${++this.sequence}`, type, charge: { ...charge } }
    }
  }

  authenticateWebhook(request: WebhookRequest): boolean {
    const header = request.headers[HEADER]
    const given = Buffer.from(Array.isArray(header) ? header[0] ?? '' : header ?? '')
    const expected = Buffer.from(this.options.webhookSecret)
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  parseWebhook(request: WebhookRequest): GatewayEvent | null {
    const body = request.body as { id?: string; type?: string; charge?: Charge } | null
    if (!body?.id || !body.type || !body.charge?.id) return null
    return { id: body.id, type: body.type, kind: 'charge', resourceId: body.charge.id, charge: body.charge, raw: body }
  }

  private mutable(chargeId: string): Charge {
    const charge = this.charges.get(chargeId)
    if (!charge) throw new PaymentError('invalid_request', `charge ${chargeId} not found`, { status: 404 })
    return charge
  }
}
