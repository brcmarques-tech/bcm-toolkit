# @bcm/whatsapp-inbox

The core of a shared WhatsApp inbox for customer service, built on the official **WhatsApp Cloud API**. Bring your own UI and database; this package brings the rules that are easy to get wrong:

- **Webhooks, safely.** The subscription handshake, `X-Hub-Signature-256` verification against the raw body (constant-time), and a parser that turns Meta's nested payload into flat, typed events: text, media, location, button/list replies, reactions, and delivery statuses with error codes.
- **Idempotent processing.** Meta retries webhooks, so a message already stored is ignored, and delivery statuses only move forward: a late *delivered* never overwrites *read*.
- **The 24-hour service window.** Free-form replies are refused once 24 hours have passed since the customer's last message; approved templates are always allowed. The check runs before the API is called.
- **Multi-tenant conversations.** One conversation per channel (phone number) and customer, assigned on creation by a pluggable policy (round-robin included). A conversation reopens when a resolved customer writes again. Unread counts, tags and statuses (open, pending, resolved) are built in.
- **Outbound messages that never get lost.** An outbound message is stored as *pending* before the API call, so it shows up immediately; a failure is recorded on it with Meta's error code.
- **A Cloud API client** for text, templates with parameters, media (by link or uploaded id), replies to a message, read receipts and media download. Errors are classified: `outside_window`, `rate_limited`, `auth`, `invalid`, `unavailable`.
- **Quick replies** with shortcuts (`/ola`) and variables (`{{nome}}`). A missing variable throws an error, so a customer never receives "Olá , tudo bem?".

No dependencies.

## Usage

```ts
import { Inbox, InMemoryInboxStore, WhatsAppCloudClient, parseWebhook, roundRobin, verifySignature, verifySubscription } from '@bcm/whatsapp-inbox'

const clients = new Map([[PHONE_NUMBER_ID, new WhatsAppCloudClient({ accessToken: TOKEN, phoneNumberId: PHONE_NUMBER_ID })]])

const inbox = new Inbox({
  store: new InMemoryInboxStore([{ id: PHONE_NUMBER_ID, tenantId: 'acme', name: 'Atendimento' }]),   // implement InboxStore on your DB
  send: (channelId, to, message) => clients.get(channelId)!.send(to, message),
  assign: roundRobin(tenantId => onlineAgents(tenantId)),
  onInbound: (conversation, message) => pushToAgents(conversation, message)
})

// Webhook endpoint (Express shown; keep the raw body for the signature)
app.get('/webhooks/whatsapp', (req, res) => {
  const challenge = verifySubscription(req.query, VERIFY_TOKEN)
  challenge ? res.send(challenge) : res.sendStatus(403)
})
app.post('/webhooks/whatsapp', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!verifySignature(req.body, req.header('x-hub-signature-256'), APP_SECRET)) return res.sendStatus(401)
  await inbox.handle(parseWebhook(JSON.parse(req.body.toString('utf8'))))
  res.sendStatus(200)
})

// Agent replies
await inbox.reply(conversationId, { type: 'text', text: 'Olá Ana, como posso ajudar?' }, agentId)
// After 24 h without a customer message this throws OutsideServiceWindowError:
await inbox.reply(conversationId, { type: 'template', name: 'retomar_conversa', language: 'pt_BR', bodyParams: ['Ana'] })
```

## Storage

`InboxStore` has an in-memory implementation for tests and prototypes. On a real database:

- Put a **unique index on the message's external id** (`wamid…`). `insertMessage` returning `false` on conflict is what makes redelivered webhooks harmless.
- Add a unique index on `(channel_id, contact_wa_id)` for conversations.
- Store media by downloading it (`downloadMedia`) soon after it arrives: Meta's media URLs are temporary.

## What has and hasn't been verified

The request bodies, webhook payload shapes and error codes follow Meta's public Cloud API documentation as I know it. The tests check them against stubbed HTTP and sample payloads. **No request has been sent to Meta from this package.** Before production, send a few messages through a test number, and check the Graph API version (`apiVersion`, default `v21.0`) and the error codes your account receives.

## Testing

```console
yarn test
```

The tests cover the handshake and signature checks, parsing of every message kind and of statuses, Cloud API request bodies and error classification, conversation creation and round-robin assignment, duplicate webhooks, the 24-hour window, forward-only statuses, failed sends kept visible, reopening, tags, unread counts, unknown channels, and quick replies.

## License

MIT
