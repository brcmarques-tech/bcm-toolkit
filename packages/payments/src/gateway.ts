import type { Cents } from './money.js'
import type { SplitShare } from './split.js'
import type { Charge, ChargeRequest, GatewayEvent, Subscription, SubscriptionRequest, WebhookRequest } from './types.js'

/**
 * The port. Your application code depends on this, never on a gateway's
 * HTTP API, so switching or adding a gateway means writing one adapter.
 */
export interface PaymentGateway {
  readonly name: string
  createCharge(request: ChargeRequest): Promise<Charge>
  getCharge(chargeId: string): Promise<Charge>
  /** Captures an authorised card charge, optionally splitting it at capture time. */
  capture(chargeId: string, options?: { amountCents?: Cents; split?: SplitShare[] }): Promise<Charge>
  /** Voids an authorisation or refunds a paid charge (fully, or `amountCents`). */
  refund(chargeId: string, amountCents?: Cents): Promise<Charge>
  createSubscription(request: SubscriptionRequest): Promise<Subscription>
  cancelSubscription(subscriptionId: string): Promise<void>
  /** Checks the webhook's credentials or signature. Must be constant-time. */
  authenticateWebhook(request: WebhookRequest): boolean
  /** Translates a webhook body. Returns null for events the adapter doesn't model. */
  parseWebhook(request: WebhookRequest): GatewayEvent | null
}

export type PaymentErrorKind =
  /** The card or the antifraud said no. Show the reason; don't retry automatically. */
  | 'declined'
  /** Our request was wrong (validation, unknown id). Fix the code or data. */
  | 'invalid_request'
  /** Credentials rejected. */
  | 'unauthorized'
  /**
   * Gateway down, timeout, 5xx or 429. The request may still have been
   * processed: before retrying a charge creation, check whether the charge
   * exists (gateway dashboard, webhook, or a lookup by your reference).
   */
  | 'unavailable'

export class PaymentError extends Error {
  constructor(
    readonly kind: PaymentErrorKind,
    message: string,
    options?: { cause?: unknown; status?: number; charge?: Charge }
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'PaymentError'
    this.status = options?.status
    this.charge = options?.charge
  }
  readonly status?: number
  /** The failed charge, for declines, so you can store it. */
  readonly charge?: Charge
}
