import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Webhook handling for the WhatsApp Cloud API: the subscription handshake,
 * the X-Hub-Signature-256 check and translation of the nested payload into
 * flat, typed events.
 */

/** GET handshake: returns the challenge to echo back, or undefined to answer 403. */
export function verifySubscription(query: Record<string, string | string[] | undefined>, verifyToken: string): string | undefined {
  const get = (k: string) => {
    const v = query[k]
    return Array.isArray(v) ? v[0] : v
  }
  if (get('hub.mode') !== 'subscribe' || !verifyToken) return undefined
  const given = Buffer.from(get('hub.verify_token') ?? '')
  const expected = Buffer.from(verifyToken)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined
  return get('hub.challenge')
}

/**
 * Checks `X-Hub-Signature-256: sha256=<hex>` against the raw request body
 * and the app secret. Use the raw bytes: re-serialised JSON won't match.
 */
export function verifySignature(rawBody: Buffer | string, signatureHeader: string | undefined, appSecret: string): boolean {
  if (!signatureHeader?.startsWith('sha256=') || !appSecret) return false
  const expected = Buffer.from(createHmac('sha256', appSecret).update(rawBody).digest('hex'))
  const given = Buffer.from(signatureHeader.slice('sha256='.length))
  return given.length === expected.length && timingSafeEqual(given, expected)
}

export type InboundContent =
  | { type: 'text'; text: string }
  | { type: 'media'; mediaType: 'image' | 'video' | 'audio' | 'document' | 'sticker'; mediaId: string; mimeType?: string; caption?: string; filename?: string }
  | { type: 'location'; latitude: number; longitude: number; name?: string; address?: string }
  | { type: 'reply'; replyId: string; title: string }
  | { type: 'reaction'; emoji: string; toMessageId: string }
  | { type: 'unsupported'; originalType: string }

export interface InboundMessageEvent {
  kind: 'message'
  /** phone_number_id that received the message: identifies the channel (and tenant). */
  channelId: string
  /** Sender's WhatsApp id (phone number in international format, digits only). */
  from: string
  contactName?: string
  messageId: string
  at: Date
  /** Id of the message being replied to, when the customer used "reply". */
  replyToMessageId?: string
  content: InboundContent
}

export type DeliveryStatus = 'sent' | 'delivered' | 'read' | 'failed'

export interface StatusEvent {
  kind: 'status'
  channelId: string
  messageId: string
  recipient: string
  status: DeliveryStatus
  at: Date
  error?: { code: number; title: string }
}

export type WebhookEvent = InboundMessageEvent | StatusEvent

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any -- external payload

const MEDIA = new Set(['image', 'video', 'audio', 'document', 'sticker'])

function content(m: Json): InboundContent {
  const type: string = m.type
  if (type === 'text') return { type: 'text', text: String(m.text?.body ?? '') }
  if (MEDIA.has(type)) {
    const media = m[type] ?? {}
    return { type: 'media', mediaType: type as 'image', mediaId: String(media.id), mimeType: media.mime_type, caption: media.caption, filename: media.filename }
  }
  if (type === 'location') return { type: 'location', latitude: Number(m.location?.latitude), longitude: Number(m.location?.longitude), name: m.location?.name, address: m.location?.address }
  if (type === 'interactive') {
    const r = m.interactive?.button_reply ?? m.interactive?.list_reply
    if (r) return { type: 'reply', replyId: String(r.id), title: String(r.title ?? '') }
  }
  if (type === 'button') return { type: 'reply', replyId: String(m.button?.payload ?? ''), title: String(m.button?.text ?? '') }
  if (type === 'reaction') return { type: 'reaction', emoji: String(m.reaction?.emoji ?? ''), toMessageId: String(m.reaction?.message_id ?? '') }
  return { type: 'unsupported', originalType: String(type) }
}

/** Flattens a webhook body into events. Unknown shapes are skipped, never thrown on. */
export function parseWebhook(body: unknown): WebhookEvent[] {
  const events: WebhookEvent[] = []
  const root = body as Json
  if (root?.object !== 'whatsapp_business_account' || !Array.isArray(root.entry)) return events
  for (const entry of root.entry) {
    for (const change of entry?.changes ?? []) {
      if (change?.field !== 'messages') continue
      const value: Json = change.value ?? {}
      const channelId = String(value.metadata?.phone_number_id ?? '')
      const names = new Map<string, string>((value.contacts ?? []).map((c: Json) => [String(c.wa_id), c.profile?.name]))
      for (const m of value.messages ?? []) {
        if (!m?.id || !m.from) continue
        events.push({
          kind: 'message',
          channelId,
          from: String(m.from),
          contactName: names.get(String(m.from)),
          messageId: String(m.id),
          at: new Date(Number(m.timestamp) * 1000),
          replyToMessageId: m.context?.id,
          content: content(m)
        })
      }
      for (const s of value.statuses ?? []) {
        if (!s?.id || !['sent', 'delivered', 'read', 'failed'].includes(s.status)) continue
        const err = s.errors?.[0]
        events.push({
          kind: 'status',
          channelId,
          messageId: String(s.id),
          recipient: String(s.recipient_id ?? ''),
          status: s.status,
          at: new Date(Number(s.timestamp) * 1000),
          error: err ? { code: Number(err.code), title: String(err.title ?? err.message ?? '') } : undefined
        })
      }
    }
  }
  return events
}
