import { describe, expect, it, vi } from 'vitest'

import {
  InMemoryLinkStore,
  InMemoryProcessedEventStore,
  LinkError,
  PaymentError,
  PaymentLinks,
  SimulatedGateway,
  WebhookProcessor,
  httpStatusFor,
  nextStatus,
  type Charge,
  type ChargeStatus
} from '../src/index.js'

const SECRET = 'x'.repeat(32)
const customer = { name: 'Ana', email: 'ana@example.com', document: '529.982.247-25' }

function setup(now = new Date('2030-01-01T12:00:00Z')) {
  const clock = { now }
  const gateway = new SimulatedGateway({ webhookSecret: 'whsec', now: () => clock.now })
  const store = new InMemoryLinkStore()
  const links = new PaymentLinks({ gateway, store, secret: SECRET, urlFor: t => `https://pay.example/l/${t}`, now: () => clock.now })
  return { clock, gateway, store, links }
}

describe('PaymentLinks', () => {
  it('creates a signed link and pays it by card', async () => {
    const { links } = setup()
    const { token, url, link } = await links.create({ amountCents: 15000, description: 'Consulta', maxInstallments: 3 })

    expect(url).toBe(`https://pay.example/l/${token}`)
    const charge = await links.pay(token, { customer, payment: { method: 'card', cardToken: 'tok_ok', installments: 3 } })

    expect(charge).toMatchObject({ status: 'paid', amountCents: 15000, metadata: { payment_link_id: link.id } })
    await expect(links.open(token)).rejects.toMatchObject({ reason: 'already_paid' })
  })

  it('rejects tampered tokens and guessed ids', async () => {
    const { links } = setup()
    const { token, link } = await links.create({ amountCents: 100, description: 'x' })

    await expect(links.open(token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'))).rejects.toMatchObject({ reason: 'invalid_token' })
    await expect(links.open(link.id)).rejects.toMatchObject({ reason: 'invalid_token' })
    await expect(links.open(`${link.id}.`)).rejects.toBeInstanceOf(LinkError)
  })

  it('expires links', async () => {
    const { links, clock } = setup()
    const { token } = await links.create({ amountCents: 100, description: 'x', expiresAt: new Date('2030-01-01T13:00:00Z') })
    await expect(links.open(token)).resolves.toBeDefined()
    clock.now = new Date('2030-01-01T13:00:00Z')
    await expect(links.open(token)).rejects.toMatchObject({ reason: 'expired' })
  })

  it('enforces allowed methods and installments', async () => {
    const { links } = setup()
    const { token } = await links.create({ amountCents: 100, description: 'x', methods: ['pix'] })
    await expect(links.pay(token, { customer, payment: { method: 'card', cardToken: 't' } })).rejects.toMatchObject({ reason: 'method_not_allowed' })

    const card = await links.create({ amountCents: 100, description: 'x', maxInstallments: 2 })
    await expect(links.pay(card.token, { customer, payment: { method: 'card', cardToken: 't', installments: 3 } })).rejects.toMatchObject({ reason: 'too_many_installments' })
  })

  it('keeps multi-use links open until the limit', async () => {
    const { links } = setup()
    const { token } = await links.create({ amountCents: 100, description: 'Workshop', maxPayments: 2 })
    await links.pay(token, { customer, payment: { method: 'card', cardToken: 't' } })
    await expect(links.open(token)).resolves.toMatchObject({ paymentsCount: 1, status: 'active' })
    await links.pay(token, { customer, payment: { method: 'card', cardToken: 't' } })
    await expect(links.open(token)).rejects.toMatchObject({ reason: 'already_paid' })
  })

  it('leaves the link open when the card is declined', async () => {
    const { links } = setup()
    const { token } = await links.create({ amountCents: 100, description: 'x' })
    await expect(links.pay(token, { customer, payment: { method: 'card', cardToken: 'tok_decline' } })).rejects.toMatchObject({ kind: 'declined' })
    await expect(links.open(token)).resolves.toMatchObject({ status: 'active' })
  })

  it('reuses a pending Pix QR code instead of issuing a second one', async () => {
    const { links } = setup()
    const { token } = await links.create({ amountCents: 500, description: 'x' })
    const first = await links.pay(token, { customer, payment: { method: 'pix' } })
    const second = await links.pay(token, { customer, payment: { method: 'pix' } })
    expect(second.id).toBe(first.id)
  })

  it('issues a new QR code once the previous one expired', async () => {
    const { links, clock } = setup()
    const { token } = await links.create({ amountCents: 500, description: 'x' })
    const first = await links.pay(token, { customer, payment: { method: 'pix', expiresInSeconds: 60 } })
    clock.now = new Date(clock.now.getTime() + 61_000)
    const second = await links.pay(token, { customer, payment: { method: 'pix' } })
    expect(second.id).not.toBe(first.id)
  })

  it('refunds a second payment that lands after a single-use link was paid', async () => {
    const { links, gateway } = setup()
    const { token } = await links.create({ amountCents: 500, description: 'x' })
    // Customer generates a Pix QR code, then also pays by card before scanning it…
    const pix = await links.pay(token, { customer, payment: { method: 'pix' } })
    await links.pay(token, { customer, payment: { method: 'card', cardToken: 't' } })
    // …and later pays the QR code too.
    gateway.simulatePixPayment(pix.id)

    const result = await links.handleCharge(await gateway.getCharge(pix.id))

    expect(result.outcome).toBe('over_limit_refunded')
    expect((await gateway.getCharge(pix.id)).status).toBe('refunded')
  })

  it('finds the link through its own records when the gateway drops metadata', async () => {
    const { links, gateway } = setup()
    const { token } = await links.create({ amountCents: 500, description: 'x' })
    const pix = await links.pay(token, { customer, payment: { method: 'pix' } })
    gateway.simulatePixPayment(pix.id)
    const { metadata: _dropped, ...withoutMetadata } = await gateway.getCharge(pix.id)

    await expect(links.handleCharge(withoutMetadata)).resolves.toMatchObject({ outcome: 'recorded' })
    await expect(links.handleCharge(withoutMetadata)).resolves.toMatchObject({ outcome: 'duplicate' })
  })

  it('refuses a split that does not add up to the link amount', async () => {
    const { links } = setup()
    await expect(
      links.create({ amountCents: 100, description: 'x', split: [{ recipientId: 'a', amountCents: 99, liable: true, chargesProcessingFee: true, chargesRemainderFee: true }] })
    ).rejects.toThrow(RangeError)
  })

  it('requires a long secret', () => {
    const { gateway, store } = setup()
    expect(() => new PaymentLinks({ gateway, store, secret: 'short' })).toThrow(RangeError)
  })
})

describe('WebhookProcessor', () => {
  it('runs the Pix flow end to end: QR code → payment → webhook → link paid', async () => {
    const { gateway, links } = setup()
    const { token } = await links.create({ amountCents: 4990, description: 'Pedido 7' })
    const charge = await links.pay(token, { customer, payment: { method: 'pix' } })
    expect(charge.status).toBe('pending')
    expect(charge.pix?.qrCode).toMatch(/^000201/)

    const processor = new WebhookProcessor({
      gateway,
      store: new InMemoryProcessedEventStore(),
      onEvent: async ({ charge }) => {
        if (charge) await links.handleCharge(charge)
      }
    })

    const outcome = await processor.handle(gateway.simulatePixPayment(charge.id))

    expect(outcome.status).toBe('processed')
    await expect(links.open(token)).rejects.toMatchObject({ reason: 'already_paid' })
  })

  it('handles each event once, even when delivered twice', async () => {
    const { gateway } = setup()
    const charge = await gateway.createCharge({ reference: 'r', customer, items: [{ description: 'x', amountCents: 10, quantity: 1 }], payment: { method: 'pix' } })
    const onEvent = vi.fn()
    const processor = new WebhookProcessor({ gateway, store: new InMemoryProcessedEventStore(), onEvent })
    const delivery = gateway.simulatePixPayment(charge.id)

    const first = await processor.handle(delivery)
    const second = await processor.handle(delivery)

    expect([first.status, second.status]).toEqual(['processed', 'duplicate'])
    expect(onEvent).toHaveBeenCalledOnce()
  })

  it('lets the gateway retry when the handler fails', async () => {
    const { gateway } = setup()
    const charge = await gateway.createCharge({ reference: 'r', customer, items: [{ description: 'x', amountCents: 10, quantity: 1 }], payment: { method: 'pix' } })
    const onEvent = vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue(undefined)
    const processor = new WebhookProcessor({ gateway, store: new InMemoryProcessedEventStore(), onEvent })
    const delivery = gateway.simulatePixPayment(charge.id)

    await expect(processor.handle(delivery)).rejects.toThrow('db down')
    await expect(processor.handle(delivery)).resolves.toMatchObject({ status: 'processed' })
    expect(onEvent).toHaveBeenCalledTimes(2)
  })

  it('trusts the gateway, not the body: a forged "paid" for an unpaid charge stays pending', async () => {
    const { gateway } = setup()
    const charge = await gateway.createCharge({ reference: 'r', customer, items: [{ description: 'x', amountCents: 10, quantity: 1 }], payment: { method: 'pix' } })
    const seen: Charge[] = []
    const processor = new WebhookProcessor({ gateway, store: new InMemoryProcessedEventStore(), onEvent: ({ charge }) => void seen.push(charge!) })

    await processor.handle(gateway.webhook('charge.paid', { ...charge, status: 'paid' }))

    expect(seen[0]!.status).toBe('pending')
  })

  it('lets a redelivery through once an abandoned claim expires', async () => {
    let t = 0
    const store = new InMemoryProcessedEventStore({ leaseMs: 1000, now: () => t })
    expect(await store.claim('e1')).toBe('claimed') // worker crashes here
    expect(await store.claim('e1')).toBe('busy')
    t = 1000
    expect(await store.claim('e1')).toBe('claimed')
    await store.complete('e1')
    t = 10_000_000
    expect(await store.claim('e1')).toBe('done')
  })

  it('rejects unauthenticated deliveries without touching the store', async () => {
    const { gateway } = setup()
    const store = new InMemoryProcessedEventStore()
    const claim = vi.spyOn(store, 'claim')
    const processor = new WebhookProcessor({ gateway, store, onEvent: vi.fn() })

    const outcome = await processor.handle({ headers: { 'x-simulated-secret': 'wrong!' }, body: {} })

    expect(outcome.status).toBe('unauthorized')
    expect(httpStatusFor(outcome)).toBe(401)
    expect(claim).not.toHaveBeenCalled()
  })

  it('applies out-of-order deliveries safely with nextStatus', async () => {
    let local: ChargeStatus = 'pending'
    for (const incoming of ['paid', 'pending', 'paid', 'partially_refunded', 'paid'] as ChargeStatus[]) {
      local = nextStatus(local, incoming).status
    }
    expect(local).toBe('partially_refunded')
  })
})

describe('SimulatedGateway', () => {
  it('authorises, captures and refunds', async () => {
    const { gateway } = setup()
    const auth = await gateway.createCharge({ reference: 'r', customer, items: [{ description: 'x', amountCents: 1000, quantity: 1 }], payment: { method: 'card', cardToken: 't', capture: false } })
    expect(auth.status).toBe('authorized')
    await gateway.capture(auth.id)
    expect(await gateway.refund(auth.id, 400)).toMatchObject({ status: 'partially_refunded', refundedCents: 400 })
    expect(await gateway.refund(auth.id)).toMatchObject({ status: 'refunded', refundedCents: 1000 })
    await expect(gateway.refund(auth.id, 1)).rejects.toBeInstanceOf(PaymentError)
  })

  it('simulates outages', async () => {
    const { gateway } = setup()
    await expect(
      gateway.createCharge({ reference: 'r', customer, items: [{ description: 'x', amountCents: 1, quantity: 1 }], payment: { method: 'card', cardToken: 'tok_unavailable' } })
    ).rejects.toMatchObject({ kind: 'unavailable' })
  })
})
