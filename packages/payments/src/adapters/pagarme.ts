import { timingSafeEqual } from 'node:crypto'

import { onlyDigits, parseDocument } from '../document.js'
import { PaymentError, type PaymentGateway } from '../gateway.js'
import type { Cents } from '../money.js'
import type { SplitShare } from '../split.js'
import type { ChargeStatus } from '../status.js'
import type {
  Charge,
  ChargeRequest,
  Customer,
  GatewayEvent,
  Subscription,
  SubscriptionRequest,
  SubscriptionStatus,
  WebhookRequest
} from '../types.js'

export interface PagarmeOptions {
  /** Secret key (sk_test_… / sk_…). Server-side only. */
  secretKey: string
  /**
   * Basic-auth credentials configured on the webhook endpoint in the
   * Pagar.me dashboard. Without them every webhook is rejected, unless
   * `allowUnauthenticatedWebhooks` is set (local development only).
   */
  webhookAuth?: { username: string; password: string }
  allowUnauthenticatedWebhooks?: boolean
  /** Text on the customer's card statement (max 13 characters at Pagar.me). */
  statementDescriptor?: string
  baseUrl?: string
  timeoutMs?: number
  fetch?: typeof fetch
}

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any -- gateway payloads

/**
 * Pagar.me API v5 (core/v5) adapter: orders with card or Pix, capture with
 * split, refunds, subscriptions and webhooks.
 */
export class PagarmeGateway implements PaymentGateway {
  readonly name = 'pagarme'
  private readonly baseUrl: string
  private readonly authHeader: string
  private readonly http: typeof fetch

  constructor(private readonly options: PagarmeOptions) {
    if (!options.secretKey) throw new Error('Pagar.me secret key is required')
    this.baseUrl = options.baseUrl ?? 'https://api.pagar.me/core/v5'
    this.authHeader = 'Basic ' + Buffer.from(`${options.secretKey}:`).toString('base64')
    this.http = options.fetch ?? fetch
  }

  async createCharge(request: ChargeRequest): Promise<Charge> {
    const order = await this.call('POST', '/orders', this.orderBody(request))
    const raw = order.charges?.[0]
    if (!raw) throw new PaymentError('unavailable', 'Pagar.me returned an order without charges')
    const charge = mapCharge(raw, order.id)
    if (charge.status === 'failed') {
      throw new PaymentError('declined', charge.failureReason ?? 'Payment declined', { charge })
    }
    return charge
  }

  async getCharge(chargeId: string): Promise<Charge> {
    return mapCharge(await this.call('GET', `/charges/${encodeURIComponent(chargeId)}`))
  }

  async capture(chargeId: string, options: { amountCents?: Cents; split?: SplitShare[] } = {}): Promise<Charge> {
    const body: Json = {}
    if (options.amountCents !== undefined) body.amount = options.amountCents
    if (options.split?.length) body.split = options.split.map(splitRule)
    return mapCharge(await this.call('POST', `/charges/${encodeURIComponent(chargeId)}/capture`, body))
  }

  async refund(chargeId: string, amountCents?: Cents): Promise<Charge> {
    const body = amountCents === undefined ? undefined : { amount: amountCents }
    return mapCharge(await this.call('DELETE', `/charges/${encodeURIComponent(chargeId)}`, body))
  }

  async createSubscription(request: SubscriptionRequest): Promise<Subscription> {
    const body: Json = {
      code: request.reference,
      plan_id: request.planId,
      payment_method: 'credit_card',
      installments: request.installments ?? 1,
      metadata: request.metadata
    }
    if (request.customer.gatewayId) body.customer_id = request.customer.gatewayId
    else body.customer = customerBody(request.customer)
    if (request.cardToken) body.card_token = request.cardToken
    else if (request.cardId) body.card_id = request.cardId
    if (this.options.statementDescriptor) body.statement_descriptor = this.options.statementDescriptor
    const sub = await this.call('POST', '/subscriptions', body)
    return { id: sub.id, status: mapSubscriptionStatus(sub.status) }
  }

  async cancelSubscription(subscriptionId: string): Promise<void> {
    await this.call('DELETE', `/subscriptions/${encodeURIComponent(subscriptionId)}`)
  }

  authenticateWebhook(request: WebhookRequest): boolean {
    const auth = this.options.webhookAuth
    // Blank credentials count as "not configured": they would match a trivial header.
    if (!auth?.username || !auth.password) return this.options.allowUnauthenticatedWebhooks === true
    const header = request.headers.authorization ?? request.headers.Authorization
    const given = Buffer.from(Array.isArray(header) ? header[0] ?? '' : header ?? '')
    const expected = Buffer.from('Basic ' + Buffer.from(`${auth.username}:${auth.password}`).toString('base64'))
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  parseWebhook(request: WebhookRequest): GatewayEvent | null {
    const body = request.body as Json | null
    const type: unknown = body?.type
    const data: Json | undefined = body?.data
    if (typeof type !== 'string' || !data || typeof data.id !== 'string') return null
    // Prefer the event id: the same charge can receive several events of one type (e.g. two partial refunds).
    const id = typeof body!.id === 'string' ? body!.id : `${type}:${data.id}:${data.status ?? ''}`

    if (type.startsWith('charge.')) {
      return { id, type, kind: 'charge', resourceId: data.id, charge: mapCharge(data), raw: body }
    }
    if (type.startsWith('order.') && data.charges?.[0]?.id) {
      const raw = data.charges[0]
      return { id, type, kind: 'charge', resourceId: raw.id, charge: mapCharge(raw, data.id), raw: body }
    }
    if (type.startsWith('subscription.')) {
      return { id, type, kind: 'subscription', resourceId: data.id, raw: body }
    }
    return { id, type, kind: 'other', resourceId: data.id, raw: body }
  }

  private orderBody(request: ChargeRequest): Json {
    const { payment } = request
    const payments: Json = {}
    if (payment.method === 'card') {
      if (!payment.cardToken && !payment.cardId) throw new PaymentError('invalid_request', 'cardToken or cardId is required')
      payments.payment_method = 'credit_card'
      payments.credit_card = {
        installments: payment.installments ?? 1,
        capture: payment.capture ?? true,
        ...(payment.cardToken ? { card_token: payment.cardToken } : { card_id: payment.cardId }),
        ...(this.options.statementDescriptor ? { statement_descriptor: this.options.statementDescriptor } : {})
      }
    } else {
      payments.payment_method = 'pix'
      payments.pix = { expires_in: payment.expiresInSeconds ?? 1800 }
    }
    if (request.split?.length) payments.split = request.split.map(splitRule)

    return {
      code: request.reference,
      closed: true,
      customer: customerBody(request.customer),
      items: request.items.map(item => ({
        amount: item.amountCents,
        description: item.description.slice(0, 256),
        quantity: item.quantity,
        code: item.code ?? request.reference
      })),
      payments: [payments],
      metadata: request.metadata
    }
  }

  private async call(method: string, path: string, body?: unknown): Promise<Json> {
    let response: Response
    try {
      response = await this.http(this.baseUrl + path, {
        method,
        headers: { Authorization: this.authHeader, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000)
      })
    } catch (err) {
      throw new PaymentError('unavailable', `Pagar.me unreachable: ${(err as Error).message}`, { cause: err })
    }
    const text = await response.text()
    const json: Json = text ? safeJson(text) : {}
    if (response.ok) return json

    const detail = describeError(json) || response.statusText
    const status = response.status
    if (status === 401 || status === 403) throw new PaymentError('unauthorized', `Pagar.me rejected the credentials: ${detail}`, { status })
    if (status === 429 || status >= 500) throw new PaymentError('unavailable', `Pagar.me ${status}: ${detail}`, { status })
    throw new PaymentError('invalid_request', `Pagar.me ${status}: ${detail}`, { status })
  }
}

function splitRule(share: SplitShare): Json {
  return {
    amount: share.amountCents,
    recipient_id: share.recipientId,
    type: 'flat',
    options: {
      liable: share.liable,
      charge_processing_fee: share.chargesProcessingFee,
      charge_remainder_fee: share.chargesRemainderFee
    }
  }
}

function customerBody(customer: Customer): Json {
  const doc = parseDocument(customer.document)
  const body: Json = {
    name: customer.name,
    email: customer.email,
    type: doc.type === 'CPF' ? 'individual' : 'company',
    document: doc.number,
    document_type: doc.type
  }
  if (customer.gatewayId) body.id = customer.gatewayId
  const phone = customer.phone && brazilianPhone(customer.phone)
  if (phone) body.phones = { mobile_phone: phone }
  return body
}

/** "+55 (11) 91234-5678" → { country_code: '55', area_code: '11', number: '912345678' } */
export function brazilianPhone(value: string): { country_code: string; area_code: string; number: string } | undefined {
  let d = onlyDigits(value)
  if ((d.length === 12 || d.length === 13) && d.startsWith('55')) d = d.slice(2)
  if (d.length !== 10 && d.length !== 11) return undefined
  return { country_code: '55', area_code: d.slice(0, 2), number: d.slice(2) }
}

export function mapCharge(raw: Json, orderId?: string): Charge {
  const amount: number = raw.amount ?? 0
  const paid: number = raw.paid_amount ?? (raw.status === 'paid' ? amount : 0)
  const canceled: number = raw.canceled_amount ?? 0
  const tx: Json = raw.last_transaction ?? {}

  let status: ChargeStatus
  switch (raw.status) {
    case 'paid':
    case 'overpaid':
      status = canceled > 0 ? 'partially_refunded' : 'paid'
      break
    case 'pending':
    case 'processing':
    case 'underpaid':
      status = tx.status === 'authorized_pending_capture' ? 'authorized' : 'pending'
      break
    case 'canceled':
      // A canceled charge that had been paid is a refund; otherwise it's a voided authorisation or an expired Pix.
      status = paid > 0 ? (canceled > 0 && canceled < paid ? 'partially_refunded' : 'refunded') : 'canceled'
      break
    case 'chargedback':
      status = 'chargedback'
      break
    case 'failed':
      status = 'failed'
      break
    default:
      // Unknown or new status: don't guess a terminal state; re-fetching later will settle it.
      status = 'pending'
  }

  const charge: Charge = {
    id: raw.id,
    orderId: orderId ?? raw.order?.id,
    reference: raw.code,
    method: raw.payment_method === 'pix' ? 'pix' : 'card',
    status,
    amountCents: amount,
    paidCents: paid,
    refundedCents: paid > 0 ? canceled : 0,
    metadata: raw.metadata ?? raw.order?.metadata ?? undefined
  }
  if (charge.method === 'pix' && tx.qr_code) {
    charge.pix = { qrCode: tx.qr_code, qrCodeUrl: tx.qr_code_url, expiresAt: tx.expires_at ? new Date(tx.expires_at) : undefined }
  }
  if (status === 'failed') {
    charge.failureReason =
      (tx.antifraud_response?.status === 'reproved' ? 'Reproved by antifraud' : undefined) ??
      tx.acquirer_message ??
      tx.gateway_response?.errors?.[0]?.message ??
      'Payment declined'
  }
  return charge
}

function mapSubscriptionStatus(status: unknown): SubscriptionStatus {
  return status === 'active' || status === 'future' || status === 'canceled' ? status : 'failed'
}

function safeJson(text: string): Json {
  try {
    return JSON.parse(text)
  } catch {
    return { message: text.slice(0, 300) }
  }
}

function describeError(json: Json): string {
  const fields = json.errors && typeof json.errors === 'object'
    ? Object.entries(json.errors as Record<string, unknown>).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`).join('; ')
    : ''
  return [json.message, fields].filter(Boolean).join(' — ')
}
