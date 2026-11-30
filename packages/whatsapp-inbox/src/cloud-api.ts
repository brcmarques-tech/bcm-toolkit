/**
 * Minimal WhatsApp Cloud API client (Graph API): the calls an inbox needs.
 * One instance per phone number (channel).
 */
export interface CloudApiOptions {
  accessToken: string
  phoneNumberId: string
  /** Graph API version. Pin it and upgrade deliberately. */
  apiVersion?: string
  baseUrl?: string
  fetch?: typeof fetch
  timeoutMs?: number
}

export type OutboundMessage =
  | { type: 'text'; text: string; previewUrl?: boolean }
  | { type: 'template'; name: string; language: string; bodyParams?: string[] }
  | { type: 'media'; mediaType: 'image' | 'video' | 'audio' | 'document'; link?: string; mediaId?: string; caption?: string; filename?: string }

export type ApiErrorKind =
  /** More than 24 h since the customer's last message: only an approved template can be sent. */
  | 'outside_window'
  | 'rate_limited'
  /** Token expired or lacks permission. */
  | 'auth'
  /** Bad request: invalid number, unknown template, wrong parameters. */
  | 'invalid'
  /** Network failure or 5xx: retry. */
  | 'unavailable'

export class WhatsAppApiError extends Error {
  constructor(
    readonly kind: ApiErrorKind,
    message: string,
    readonly code?: number,
    readonly status?: number,
    options?: { cause?: unknown }
  ) {
    super(message, options)
    this.name = 'WhatsAppApiError'
  }
}

/** Error codes documented by Meta for the cases an inbox has to handle differently. */
const OUTSIDE_WINDOW = new Set([131047])
const RATE_LIMIT = new Set([4, 80007, 130429, 131048, 131056])
const AUTH = new Set([0, 3, 10, 190, 200, 299])

export class WhatsAppCloudClient {
  private readonly base: string
  private readonly http: typeof fetch

  constructor(private readonly options: CloudApiOptions) {
    if (!options.accessToken || !options.phoneNumberId) throw new Error('accessToken and phoneNumberId are required')
    this.base = `${options.baseUrl ?? 'https://graph.facebook.com'}/${options.apiVersion ?? 'v21.0'}`
    this.http = options.fetch ?? fetch
  }

  /** Sends a message and returns its id (wamid…), which delivery-status webhooks refer to. */
  async send(to: string, message: OutboundMessage, options: { replyToMessageId?: string } = {}): Promise<string> {
    const body: Record<string, unknown> = { messaging_product: 'whatsapp', recipient_type: 'individual', to: to.replace(/\D/g, '') }
    if (options.replyToMessageId) body.context = { message_id: options.replyToMessageId }
    if (message.type === 'text') {
      if (!message.text.trim()) throw new WhatsAppApiError('invalid', 'empty message')
      Object.assign(body, { type: 'text', text: { body: message.text, preview_url: message.previewUrl ?? false } })
    } else if (message.type === 'template') {
      const components = message.bodyParams?.length ? [{ type: 'body', parameters: message.bodyParams.map(text => ({ type: 'text', text })) }] : undefined
      Object.assign(body, { type: 'template', template: { name: message.name, language: { code: message.language }, ...(components ? { components } : {}) } })
    } else {
      if (!message.link === !message.mediaId) throw new WhatsAppApiError('invalid', 'media needs exactly one of link or mediaId')
      const media: Record<string, unknown> = message.link ? { link: message.link } : { id: message.mediaId }
      if (message.caption && message.mediaType !== 'audio') media.caption = message.caption
      if (message.filename && message.mediaType === 'document') media.filename = message.filename
      Object.assign(body, { type: message.mediaType, [message.mediaType]: media })
    }
    const json = await this.call('POST', `/${this.options.phoneNumberId}/messages`, body)
    const id = json.messages?.[0]?.id
    if (typeof id !== 'string') throw new WhatsAppApiError('unavailable', 'response has no message id')
    return id
  }

  /** Marks an inbound message (and the ones before it) as read: the customer sees blue ticks. */
  async markRead(messageId: string): Promise<void> {
    await this.call('POST', `/${this.options.phoneNumberId}/messages`, { messaging_product: 'whatsapp', status: 'read', message_id: messageId })
  }

  /** Downloads inbound media. The temporary URL from the API also requires the token. */
  async downloadMedia(mediaId: string): Promise<{ data: Buffer; mimeType?: string }> {
    const meta = await this.call('GET', `/${encodeURIComponent(mediaId)}`)
    if (typeof meta.url !== 'string') throw new WhatsAppApiError('unavailable', 'media has no download url')
    const res = await this.raw('GET', meta.url)
    return { data: Buffer.from(await res.arrayBuffer()), mimeType: meta.mime_type }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Graph API payloads
  private async call(method: string, path: string, body?: unknown): Promise<Record<string, any>> {
    const res = await this.raw(method, this.base + path, body)
    const text = await res.text()
    try {
      return text ? JSON.parse(text) : {}
    } catch {
      throw new WhatsAppApiError('unavailable', 'response is not JSON')
    }
  }

  private async raw(method: string, url: string, body?: unknown): Promise<Response> {
    let res: Response
    try {
      res = await this.http(url, {
        method,
        headers: { Authorization: `Bearer ${this.options.accessToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 20_000)
      })
    } catch (err) {
      throw new WhatsAppApiError('unavailable', `WhatsApp API unreachable: ${(err as Error).message}`, undefined, undefined, { cause: err })
    }
    if (res.ok) return res
    let err: { code?: number; message?: string; error_data?: { details?: string } } = {}
    try {
      err = ((await res.json()) as { error?: typeof err }).error ?? {}
    } catch {
      /* not JSON */
    }
    const code = err.code
    const message = [err.message, err.error_data?.details].filter(Boolean).join(': ') || `HTTP ${res.status}`
    if (code !== undefined && OUTSIDE_WINDOW.has(code)) throw new WhatsAppApiError('outside_window', message, code, res.status)
    if ((code !== undefined && RATE_LIMIT.has(code)) || res.status === 429) throw new WhatsAppApiError('rate_limited', message, code, res.status)
    if ((code !== undefined && AUTH.has(code)) || res.status === 401 || res.status === 403) throw new WhatsAppApiError('auth', message, code, res.status)
    if (res.status >= 500) throw new WhatsAppApiError('unavailable', message, code, res.status)
    throw new WhatsAppApiError('invalid', message, code, res.status)
  }
}
