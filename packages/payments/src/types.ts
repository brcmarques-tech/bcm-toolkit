import type { Cents } from './money.js'
import type { SplitShare } from './split.js'
import type { ChargeStatus } from './status.js'

export interface Customer {
  /** Gateway customer id, when the customer already exists there. */
  gatewayId?: string
  name: string
  email: string
  /** CPF or CNPJ, digits only or formatted. */
  document: string
  /** E.164 or Brazilian format, e.g. "+55 11 91234-5678". */
  phone?: string
}

export interface LineItem {
  description: string
  amountCents: Cents
  quantity: number
  code?: string
}

export type PaymentMethod = 'card' | 'pix'

export interface CardPaymentInput {
  method: 'card'
  /** One-time token created in the browser/app by the gateway's tokenisation script. */
  cardToken?: string
  /** Id of a card saved at the gateway. */
  cardId?: string
  installments?: number
  /** false = authorise only, capture later (e.g. on delivery). Default true. */
  capture?: boolean
}

export interface PixPaymentInput {
  method: 'pix'
  /** QR code lifetime. Default 30 minutes. */
  expiresInSeconds?: number
}

export interface ChargeRequest {
  /** Your reference for this charge (order id, link id…). Sent as the gateway's code/reference. */
  reference: string
  customer: Customer
  items: LineItem[]
  payment: CardPaymentInput | PixPaymentInput
  split?: SplitShare[]
  metadata?: Record<string, string>
}

export interface PixDetails {
  /** Copy-and-paste code ("Pix copia e cola"). */
  qrCode: string
  /** Image URL of the QR code, when the gateway provides one. */
  qrCodeUrl?: string
  expiresAt?: Date
}

/** A charge as the rest of your system sees it, whatever the gateway. */
export interface Charge {
  /** Gateway charge id. */
  id: string
  /** Gateway order id, when the gateway groups charges into orders. */
  orderId?: string
  reference?: string
  method: PaymentMethod
  status: ChargeStatus
  amountCents: Cents
  paidCents: Cents
  refundedCents: Cents
  pix?: PixDetails
  /** Human-readable reason when the charge failed (acquirer or antifraud message). */
  failureReason?: string
  metadata?: Record<string, string>
}

export interface SubscriptionRequest {
  reference: string
  customer: Customer
  /** Plan id at the gateway. */
  planId: string
  cardToken?: string
  cardId?: string
  installments?: number
  metadata?: Record<string, string>
}

export type SubscriptionStatus = 'active' | 'future' | 'failed' | 'canceled'

export interface Subscription {
  id: string
  status: SubscriptionStatus
}

/** A webhook, translated from the gateway's format. */
export interface GatewayEvent {
  /** Unique id of this delivery's event, used for deduplication. */
  id: string
  /** Gateway's own event name, e.g. "charge.paid". */
  type: string
  kind: 'charge' | 'subscription' | 'other'
  /** Charge or subscription id the event is about. */
  resourceId: string
  /** Status as reported in the body. Prefer re-fetching the charge: bodies can be stale. */
  charge?: Charge
  raw: unknown
}

export interface WebhookRequest {
  headers: Record<string, string | string[] | undefined>
  /** Parsed JSON body. */
  body: unknown
}
