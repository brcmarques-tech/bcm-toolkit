# @bcm/payments

Payments for Brazilian SaaS and marketplaces, behind one gateway-agnostic interface:

- **Card and Pix charges.** Authorise now and capture later (for example on delivery), refund fully or partially.
- **Marketplace split.** Business rules like "vendor gets 85%, courier gets R$ 7,00, platform keeps the rest" become shares that add up to the exact cent, with fees and chargeback liability on the platform.
- **Payment links you own.** Your page, your branding, any gateway behind it. Signed, unguessable tokens; expiry; single or multi-use; allowed methods and installments per link. A pending Pix QR code is reused rather than issued twice, and a payment that lands after the link is already paid is refunded automatically.
- **Webhooks done right.** Authenticate, deduplicate, re-fetch the charge from the gateway instead of trusting the body, and only mark the event done once your handler succeeds.
- **A charge state machine.** Late, duplicated and out-of-order events can't move a charge backwards.
- **Money in integer cents.** It parses `"1.234,56"`, `"1,234.56"` and `"R$ 10"` safely, without floating point.
- **CPF/CNPJ validation and phone normalisation** for gateway payloads.

Adapters included: **Pagar.me v5** and a **simulated gateway** that runs fully offline, including Pix confirmations, for development, demos and tests. The core has no runtime dependencies and needs Node 20 or later.

## Quick start

```ts
import {
  PagarmeGateway, PaymentLinks, WebhookProcessor, buildSplit, toCents, httpStatusFor,
  InMemoryLinkStore, InMemoryProcessedEventStore
} from '@bcm/payments'

const gateway = new PagarmeGateway({
  secretKey: process.env.PAGARME_SECRET_KEY!,
  webhookAuth: { username: process.env.PAGARME_WEBHOOK_USER!, password: process.env.PAGARME_WEBHOOK_PASS! }
})

// 1. A link that splits the money between a vendor and the platform
const links = new PaymentLinks({ gateway, store: new InMemoryLinkStore(), secret: process.env.LINK_SECRET!, urlFor: t => `https://pay.myapp.com/l/${t}` })
const amount = toCents('149,90')
const { url, token } = await links.create({
  amountCents: amount,
  description: 'Consulta',
  methods: ['pix', 'card'],
  maxInstallments: 3,
  split: buildSplit(amount, { primaryRecipientId: 're_platform', rules: [{ recipientId: 're_vendor', percent: 85 }] })
})

// 2. The customer pays on your page (card token comes from the gateway's browser script)
const customer = { name: 'Ana Souza', email: 'ana@example.com', document: '529.982.247-25' }
const charge = await links.pay(token, { customer, payment: { method: 'pix' } })
charge.pix?.qrCode // "Pix copia e cola"

// 3. The gateway confirms through a webhook
const webhooks = new WebhookProcessor({
  gateway,
  store: new InMemoryProcessedEventStore(),
  // handleCharge counts the payment, or refunds it if the link was already paid
  onEvent: async ({ charge }) => { if (charge) await links.handleCharge(charge) }
})
app.post('/webhooks/payments', async (req, res) => {
  const outcome = await webhooks.handle({ headers: req.headers, body: req.body })
  res.status(httpStatusFor(outcome)).json(outcome)
})
```

A complete, runnable version is in [`examples/payments-express`](../../examples/payments-express). It works without any keys, on the simulated gateway.

## Webhook pipeline

```mermaid
flowchart LR
  A[delivery] --> B{authentic?}
  B -->|no| U[401]
  B -->|yes| C[parse]
  C -->|unknown event| I[200 ignored]
  C --> D{claim event id}
  D -->|done before| DUP[200 duplicate]
  D -->|another worker| BUSY[409 retry later]
  D -->|claimed| E[re-fetch charge from gateway]
  E --> F[your handler]
  F -->|ok| G[mark done → 200]
  F -->|throws| H[release claim → 500, gateway redelivers]
```

Two choices here differ from many integrations:

- **The event is marked done only after the handler succeeds.** If you mark it first and the handler then crashes, the gateway's redelivery gets skipped as a duplicate and the payment is never recorded.
- **The charge is re-fetched from the gateway.** A webhook body can be stale, arrive out of order or, if credentials leak, be forged. The extra GET per event is cheap insurance. Turn it off with `confirmWithGateway: false` if you must.

Links are found through their own attempt records (charge id → link id), not only through metadata echoed by the gateway, which not every gateway event carries.

Deduplication uses the gateway's event id, not the charge id: the same charge can legitimately receive two `charge.refunded` events for two partial refunds.

## Charge lifecycle

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> authorized
  pending --> paid
  pending --> failed
  pending --> canceled
  authorized --> paid
  authorized --> canceled
  paid --> partially_refunded
  paid --> refunded
  paid --> chargedback
  partially_refunded --> partially_refunded
  partially_refunded --> refunded
  partially_refunded --> chargedback
```

Use `nextStatus(local, incoming)` when you store a charge: it returns the new status, or tells you the incoming one was stale and ignored.

## Bring your own storage

| Interface | In-memory default | Production implementation |
|---|---|---|
| `ProcessedEventStore` | `InMemoryProcessedEventStore` | table with a unique key on the event id plus a `claimed_at` column, so a claim left by a crashed worker expires after a few minutes; or Redis `SET NX` with a TTL |
| `LinkStore` | `InMemoryLinkStore` | links table plus a link-attempts table (charge id → link id); `recordPayment` as one conditional `UPDATE … WHERE payments_count < max_payments` |
| `PaymentGateway` | `PagarmeGateway`, `SimulatedGateway` | write one adapter per extra gateway |

## Errors

Every gateway failure is a `PaymentError` with a `kind`:

| kind | Meaning | What to do |
|---|---|---|
| `declined` | card refused or antifraud reproved; `error.charge` holds the failed charge | show the message and let the customer try another card |
| `invalid_request` | validation error or unknown id | fix the data or the code |
| `unauthorized` | wrong API key | check configuration |
| `unavailable` | timeout, network error, 429 or 5xx | the request may still have gone through: check for the charge before creating another one |

## Pagar.me notes

- Card data never touches your server: tokenise in the browser with Pagar.me's script and send the `card_token`.
- Webhooks are authenticated with the basic-auth credentials you set on the endpoint in the dashboard. Without `webhookAuth`, or with a blank username or password, the adapter rejects every webhook (fail closed); `allowUnauthenticatedWebhooks` exists for local development only.
- Charge statuses the adapter doesn't recognise map to `pending`, never to a terminal state.
- A canceled charge that had been paid is reported as `refunded` or `partially_refunded`. One that was never paid (a voided authorisation or an expired Pix) is `canceled`.
- The adapter is tested against stubbed HTTP responses, and its request and response shapes follow a Pagar.me v5 integration that runs in production. Run your own flows in the Pagar.me sandbox before going live.

## Testing

```console
yarn test
```

The tests cover money parsing and allocation (including an exhaustive "always adds up" check), split building, CPF/CNPJ, the state machine, every Pagar.me request body and status mapping, the webhook pipeline (duplicates, retries after a failed handler, forged bodies, bad credentials), payment links (tampering, expiry, limits, Pix QR reuse, automatic refund of a second payment, links found without gateway metadata) and the end-to-end Pix flow on the simulated gateway.

## License

MIT
