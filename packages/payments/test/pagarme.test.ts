import { describe, expect, it } from 'vitest'

import { PagarmeGateway, PaymentError, brazilianPhone, buildSplit, type ChargeRequest } from '../src/index.js'

type Call = { url: string; method: string; headers: Record<string, string>; body?: any }

/** fetch stub: records requests and replies with the queued responses. */
function fakeFetch(...responses: Array<{ status?: number; body: unknown } | Error>) {
  const calls: Call[] = []
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: String(init.method),
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined
    })
    const next = responses.shift()
    if (!next) throw new Error('unexpected request')
    if (next instanceof Error) throw next
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 })
  }) as unknown as typeof fetch
  return { calls, fn }
}

const customer = { name: 'Ana Souza', email: 'ana@example.com', document: '529.982.247-25', phone: '+55 (11) 91234-5678' }
const items = [{ description: 'Plano mensal', amountCents: 9990, quantity: 1 }]

const paidCard = {
  id: 'or_1',
  status: 'paid',
  charges: [{ id: 'ch_1', code: 'ref-1', amount: 9990, paid_amount: 9990, status: 'paid', payment_method: 'credit_card', last_transaction: { status: 'captured' } }]
}

describe('PagarmeGateway', () => {
  it('creates a card order with split and maps the charge', async () => {
    const http = fakeFetch({ body: paidCard })
    const gw = new PagarmeGateway({ secretKey: 'sk_test_x', statementDescriptor: 'MYSHOP', fetch: http.fn })
    const split = buildSplit(9990, { primaryRecipientId: 're_platform', rules: [{ recipientId: 're_vendor', percent: 80 }] })
    const request: ChargeRequest = {
      reference: 'ref-1',
      customer,
      items,
      payment: { method: 'card', cardToken: 'token_abc', installments: 3 },
      split,
      metadata: { order_id: '42' }
    }

    const charge = await gw.createCharge(request)

    const call = http.calls[0]!
    expect(call.url).toBe('https://api.pagar.me/core/v5/orders')
    expect(call.method).toBe('POST')
    expect(call.headers.Authorization).toBe('Basic ' + Buffer.from('sk_test_x:').toString('base64'))
    expect(call.body).toEqual({
      code: 'ref-1',
      closed: true,
      customer: {
        name: 'Ana Souza',
        email: 'ana@example.com',
        type: 'individual',
        document: '52998224725',
        document_type: 'CPF',
        phones: { mobile_phone: { country_code: '55', area_code: '11', number: '912345678' } }
      },
      items: [{ amount: 9990, description: 'Plano mensal', quantity: 1, code: 'ref-1' }],
      payments: [
        {
          payment_method: 'credit_card',
          credit_card: { installments: 3, capture: true, card_token: 'token_abc', statement_descriptor: 'MYSHOP' },
          split: [
            { amount: 7992, recipient_id: 're_vendor', type: 'flat', options: { liable: false, charge_processing_fee: false, charge_remainder_fee: false } },
            { amount: 1998, recipient_id: 're_platform', type: 'flat', options: { liable: true, charge_processing_fee: true, charge_remainder_fee: true } }
          ]
        }
      ],
      metadata: { order_id: '42' }
    })
    expect(charge).toMatchObject({ id: 'ch_1', orderId: 'or_1', status: 'paid', method: 'card', paidCents: 9990, reference: 'ref-1' })
  })

  it('returns the Pix QR code', async () => {
    const http = fakeFetch({
      body: {
        id: 'or_2',
        charges: [{
          id: 'ch_2', amount: 5000, status: 'pending', payment_method: 'pix',
          last_transaction: { qr_code: '000201PIX', qr_code_url: 'https://qr.example/x.png', expires_at: '2030-01-01T00:30:00Z' }
        }]
      }
    })
    const gw = new PagarmeGateway({ secretKey: 'sk', fetch: http.fn })

    const charge = await gw.createCharge({ reference: 'r', customer, items, payment: { method: 'pix', expiresInSeconds: 600 } })

    expect(http.calls[0]!.body.payments[0]).toEqual({ payment_method: 'pix', pix: { expires_in: 600 } })
    expect(charge.status).toBe('pending')
    expect(charge.pix).toEqual({ qrCode: '000201PIX', qrCodeUrl: 'https://qr.example/x.png', expiresAt: new Date('2030-01-01T00:30:00Z') })
  })

  it('turns a refused card into a declined error that carries the charge', async () => {
    const http = fakeFetch({
      body: { id: 'or_3', charges: [{ id: 'ch_3', amount: 100, status: 'failed', payment_method: 'credit_card', last_transaction: { acquirer_message: 'Saldo insuficiente' } }] }
    })
    const gw = new PagarmeGateway({ secretKey: 'sk', fetch: http.fn })

    const err = await gw.createCharge({ reference: 'r', customer, items, payment: { method: 'card', cardToken: 't' } }).catch(e => e)

    expect(err).toBeInstanceOf(PaymentError)
    expect(err.kind).toBe('declined')
    expect(err.message).toBe('Saldo insuficiente')
    expect(err.charge.id).toBe('ch_3')
  })

  it('reports antifraud reprovals distinctly', async () => {
    const http = fakeFetch({
      body: { id: 'o', charges: [{ id: 'c', amount: 1, status: 'failed', payment_method: 'credit_card', last_transaction: { acquirer_message: 'Transação aprovada', antifraud_response: { status: 'reproved' } } }] }
    })
    const gw = new PagarmeGateway({ secretKey: 'sk', fetch: http.fn })
    const err = await gw.createCharge({ reference: 'r', customer, items, payment: { method: 'card', cardToken: 't' } }).catch(e => e)
    expect(err.message).toBe('Reproved by antifraud')
  })

  it.each([
    [{ status: 401, body: { message: 'Authorization has been denied' } }, 'unauthorized'],
    [{ status: 422, body: { message: 'The request is invalid.', errors: { 'customer.document': ['invalid'] } } }, 'invalid_request'],
    [{ status: 503, body: {} }, 'unavailable'],
    [new TypeError('fetch failed'), 'unavailable']
  ])('classifies HTTP failures (%#)', async (response, kind) => {
    const gw = new PagarmeGateway({ secretKey: 'sk', fetch: fakeFetch(response).fn })
    const err = await gw.getCharge('ch_x').catch(e => e)
    expect(err).toBeInstanceOf(PaymentError)
    expect(err.kind).toBe(kind)
  })

  it('includes field errors in the message', async () => {
    const gw = new PagarmeGateway({ secretKey: 'sk', fetch: fakeFetch({ status: 422, body: { message: 'The request is invalid.', errors: { 'customer.document': ['invalid'] } } }).fn })
    await expect(gw.getCharge('x')).rejects.toThrow('customer.document: invalid')
  })

  it('captures with split and refunds partially', async () => {
    const http = fakeFetch(
      { body: { id: 'ch_1', amount: 1000, paid_amount: 1000, status: 'paid', payment_method: 'credit_card' } },
      { body: { id: 'ch_1', amount: 1000, paid_amount: 1000, canceled_amount: 300, status: 'paid', payment_method: 'credit_card' } },
      { body: { id: 'ch_1', amount: 1000, paid_amount: 1000, canceled_amount: 1000, status: 'canceled', payment_method: 'credit_card' } }
    )
    const gw = new PagarmeGateway({ secretKey: 'sk', fetch: http.fn })

    await gw.capture('ch_1', { split: buildSplit(1000, { primaryRecipientId: 'p', rules: [] }) })
    const partial = await gw.refund('ch_1', 300)
    const full = await gw.refund('ch_1')

    expect(http.calls[0]).toMatchObject({ method: 'POST', url: expect.stringMatching(/\/charges\/ch_1\/capture$/) })
    expect(http.calls[0]!.body.split).toHaveLength(1)
    expect(http.calls[1]).toMatchObject({ method: 'DELETE', body: { amount: 300 } })
    expect(http.calls[2]!.body).toBeUndefined()
    expect(partial).toMatchObject({ status: 'partially_refunded', refundedCents: 300 })
    expect(full).toMatchObject({ status: 'refunded', refundedCents: 1000 })
  })

  it('distinguishes a voided authorisation from a refund', async () => {
    const http = fakeFetch(
      { body: { id: 'a', amount: 500, status: 'pending', payment_method: 'credit_card', last_transaction: { status: 'authorized_pending_capture' } } },
      { body: { id: 'a', amount: 500, canceled_amount: 500, status: 'canceled', payment_method: 'credit_card' } }
    )
    const gw = new PagarmeGateway({ secretKey: 'sk', fetch: http.fn })
    expect((await gw.getCharge('a')).status).toBe('authorized')
    expect(await gw.refund('a')).toMatchObject({ status: 'canceled', refundedCents: 0 })
  })

  it('creates and cancels subscriptions', async () => {
    const http = fakeFetch({ body: { id: 'sub_1', status: 'active' } }, { body: {} })
    const gw = new PagarmeGateway({ secretKey: 'sk', fetch: http.fn })

    const sub = await gw.createSubscription({ reference: 'u1', customer: { ...customer, gatewayId: 'cus_1' }, planId: 'plan_1', cardToken: 't' })
    await gw.cancelSubscription('sub_1')

    expect(http.calls[0]!.body).toMatchObject({ plan_id: 'plan_1', customer_id: 'cus_1', card_token: 't', payment_method: 'credit_card', code: 'u1' })
    expect(sub).toEqual({ id: 'sub_1', status: 'active' })
    expect(http.calls[1]).toMatchObject({ method: 'DELETE', url: expect.stringMatching(/\/subscriptions\/sub_1$/) })
  })

  describe('webhooks', () => {
    const auth = { username: 'hook', password: 's3cret' }
    const header = 'Basic ' + Buffer.from('hook:s3cret').toString('base64')

    it('accepts only the configured basic-auth credentials', () => {
      const gw = new PagarmeGateway({ secretKey: 'sk', webhookAuth: auth })
      expect(gw.authenticateWebhook({ headers: { authorization: header }, body: {} })).toBe(true)
      expect(gw.authenticateWebhook({ headers: { authorization: header + 'x' }, body: {} })).toBe(false)
      expect(gw.authenticateWebhook({ headers: {}, body: {} })).toBe(false)
    })

    it('treats blank credentials as not configured', () => {
      const gw = new PagarmeGateway({ secretKey: 'sk', webhookAuth: { username: '', password: '' } })
      const trivial = 'Basic ' + Buffer.from(':').toString('base64')
      expect(gw.authenticateWebhook({ headers: { authorization: trivial }, body: {} })).toBe(false)
    })

    it('fails closed when no credentials are configured', () => {
      expect(new PagarmeGateway({ secretKey: 'sk' }).authenticateWebhook({ headers: {}, body: {} })).toBe(false)
      expect(new PagarmeGateway({ secretKey: 'sk', allowUnauthenticatedWebhooks: true }).authenticateWebhook({ headers: {}, body: {} })).toBe(true)
    })

    it('parses charge and order events, keyed by the event id', () => {
      const gw = new PagarmeGateway({ secretKey: 'sk' })
      const charge = gw.parseWebhook({ headers: {}, body: { id: 'hook_1', type: 'charge.paid', data: { id: 'ch_9', amount: 10, status: 'paid', payment_method: 'pix' } } })
      const order = gw.parseWebhook({ headers: {}, body: { id: 'hook_2', type: 'order.paid', data: { id: 'or_9', charges: [{ id: 'ch_9', amount: 10, status: 'paid' }] } } })
      expect(charge).toMatchObject({ id: 'hook_1', kind: 'charge', resourceId: 'ch_9', charge: { status: 'paid', method: 'pix' } })
      expect(order).toMatchObject({ id: 'hook_2', kind: 'charge', resourceId: 'ch_9', charge: { orderId: 'or_9' } })
      expect(gw.parseWebhook({ headers: {}, body: { nonsense: true } })).toBeNull()
    })
  })

  it('maps unknown statuses to pending, not to a terminal state', async () => {
    const gw = new PagarmeGateway({ secretKey: 'sk', fetch: fakeFetch({ body: { id: 'c', amount: 1, status: 'some_new_status' } }).fn })
    expect((await gw.getCharge('c')).status).toBe('pending')
  })

  it('reads metadata from the order when the charge has none', async () => {
    const gw = new PagarmeGateway({ secretKey: 'sk', fetch: fakeFetch({ body: { id: 'c', amount: 1, status: 'paid', order: { id: 'o', metadata: { k: 'v' } } } }).fn })
    expect((await gw.getCharge('c')).metadata).toEqual({ k: 'v' })
  })

  it('normalises phone numbers', () => {
    expect(brazilianPhone('(21) 3333-4444')).toEqual({ country_code: '55', area_code: '21', number: '33334444' })
    expect(brazilianPhone('5511912345678')).toEqual({ country_code: '55', area_code: '11', number: '912345678' })
    expect(brazilianPhone('123')).toBeUndefined()
  })
})
