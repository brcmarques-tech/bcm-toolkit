import express from 'express'

import {
  InMemoryLinkStore,
  InMemoryProcessedEventStore,
  LinkError,
  PagarmeGateway,
  PaymentError,
  PaymentLinks,
  SimulatedGateway,
  WebhookProcessor,
  httpStatusFor,
  toCents,
  type PaymentGateway
} from '@bcm/payments'

/**
 * Payment links + webhooks in ~100 lines. With no PAGARME_SECRET_KEY it runs
 * fully offline on the simulated gateway, including Pix confirmations.
 */
const live = Boolean(process.env.PAGARME_SECRET_KEY)
if (live) {
  // Refuse to start half-configured: blank webhook credentials or the dev link secret would be exploitable.
  const missing = ['PAGARME_WEBHOOK_USER', 'PAGARME_WEBHOOK_PASS', 'LINK_SECRET'].filter(k => !process.env[k])
  if (missing.length) throw new Error(`Missing ${missing.join(', ')} for Pagar.me mode`)
}
const simulated = live ? undefined : new SimulatedGateway({ webhookSecret: 'dev-webhook-secret' })
const gateway: PaymentGateway =
  simulated ??
  new PagarmeGateway({
    secretKey: process.env.PAGARME_SECRET_KEY!,
    statementDescriptor: process.env.PAGARME_STATEMENT_DESCRIPTOR,
    webhookAuth: { username: process.env.PAGARME_WEBHOOK_USER!, password: process.env.PAGARME_WEBHOOK_PASS! }
  })

const baseUrl = process.env.PUBLIC_URL ?? 'http://localhost:3000'
const links = new PaymentLinks({
  gateway,
  store: new InMemoryLinkStore(), // replace with your database
  secret: live ? process.env.LINK_SECRET! : 'dev-only-secret-change-me-0123456789abcdef',
  urlFor: token => `${baseUrl}/l/${token}`
})

const webhooks = new WebhookProcessor({
  gateway,
  store: new InMemoryProcessedEventStore(), // replace with a table with a unique key
  onEvent: async ({ event, charge }) => {
    console.log(`[webhook] ${event.type} ${charge?.id} → ${charge?.status}`)
    if (!charge) return
    const result = await links.handleCharge(charge)
    if (result.outcome === 'over_limit_refunded') console.warn(`[links] link already paid, refunded ${charge.id}`)
  }
})

const app = express()
app.use(express.json())

// Express 4 doesn't forward rejected promises to the error handler; this does.
type AsyncHandler = (req: express.Request, res: express.Response) => Promise<unknown>
const route = (fn: AsyncHandler): express.RequestHandler => (req, res, next) => void fn(req, res).catch(next)

// Back office: create a link
app.post('/links', route(async (req, res) => {
  const { amount, description, methods, maxInstallments, expiresInHours } = req.body ?? {}
  const { link, url } = await links.create({
    amountCents: toCents(amount),
    description: String(description ?? 'Pagamento'),
    methods,
    maxInstallments,
    expiresAt: expiresInHours ? new Date(Date.now() + expiresInHours * 3_600_000) : undefined
  })
  res.status(201).json({ id: link.id, url })
}))

// Public: what the checkout page shows
app.get('/l/:token', route(async (req, res) => {
  const link = await links.open(String(req.params.token))
  res.json({ description: link.description, amountCents: link.amountCents, methods: link.methods, maxInstallments: link.maxInstallments })
}))

// Public: pay. The card token comes from the gateway's JS in the browser; card numbers never reach this server.
app.post('/l/:token/pay', route(async (req, res) => {
  const { customer, method, cardToken, installments } = req.body ?? {}
  const charge = await links.pay(String(req.params.token), {
    customer,
    payment: method === 'pix' ? { method: 'pix' } : { method: 'card', cardToken, installments }
  })
  res.json({ chargeId: charge.id, status: charge.status, pix: charge.pix })
}))

app.post('/webhooks/payments', route(async (req, res) => {
  const outcome = await webhooks.handle({ headers: req.headers, body: req.body })
  res.status(httpStatusFor(outcome)).json(outcome)
}))

// Development only: pretend the customer paid the Pix QR code.
app.post('/dev/pix-paid/:chargeId', route(async (req, res) => {
  if (!simulated) return res.status(404).end()
  const outcome = await webhooks.handle(simulated.simulatePixPayment(String(req.params.chargeId)))
  return res.json(outcome)
}))

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof LinkError) return res.status(err.reason === 'invalid_token' || err.reason === 'not_found' ? 404 : 409).json({ error: err.reason })
  if (err instanceof PaymentError) return res.status(err.kind === 'declined' ? 402 : err.kind === 'unavailable' ? 503 : 400).json({ error: err.kind, message: err.message })
  if (err instanceof RangeError) return res.status(400).json({ error: 'invalid_input', message: err.message })
  console.error(err)
  return res.status(500).json({ error: 'internal' })
})

const port = Number(process.env.PORT ?? 3000)
app.listen(port, () => console.log(`payments example on :${port} (${simulated ? 'simulated gateway' : 'Pagar.me'})`))
