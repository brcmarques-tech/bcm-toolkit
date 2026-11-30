import { createHmac } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import {
  findQuickReplies,
  Inbox,
  InMemoryInboxStore,
  MissingVariableError,
  OutsideServiceWindowError,
  parseWebhook,
  renderQuickReply,
  roundRobin,
  verifySignature,
  verifySubscription,
  WhatsAppApiError,
  WhatsAppCloudClient
} from '../src/index.js'

const PHONE_ID = '1098765432'
const hook = (value: Record<string, unknown>) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'WABA', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '5511900000000', phone_number_id: PHONE_ID }, ...value } }] }]
})
const textIn = (id: string, from: string, body: string, ts: number) => hook({ contacts: [{ profile: { name: 'Ana' }, wa_id: from }], messages: [{ from, id, timestamp: String(ts), type: 'text', text: { body } }] })
const status = (id: string, s: string, ts: number, errors?: unknown[]) => hook({ statuses: [{ id, status: s, timestamp: String(ts), recipient_id: '5511912345678', errors }] })

describe('webhook', () => {
  it('answers the subscription handshake only with the right token', () => {
    expect(verifySubscription({ 'hub.mode': 'subscribe', 'hub.verify_token': 'tok', 'hub.challenge': '123' }, 'tok')).toBe('123')
    expect(verifySubscription({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '123' }, 'tok')).toBeUndefined()
    expect(verifySubscription({ 'hub.mode': 'subscribe', 'hub.verify_token': '', 'hub.challenge': '1' }, '')).toBeUndefined()
  })

  it('verifies X-Hub-Signature-256 against the raw body', () => {
    const raw = JSON.stringify(textIn('wamid.1', '5511912345678', 'oi', 1))
    const sig = 'sha256=' + createHmac('sha256', 'app-secret').update(raw).digest('hex')
    expect(verifySignature(raw, sig, 'app-secret')).toBe(true)
    expect(verifySignature(raw + ' ', sig, 'app-secret')).toBe(false)
    expect(verifySignature(raw, sig, 'other')).toBe(false)
    expect(verifySignature(raw, undefined, 'app-secret')).toBe(false)
    expect(verifySignature(raw, sig, '')).toBe(false)
  })

  it('flattens messages of every kind and delivery statuses', () => {
    const events = parseWebhook(
      hook({
        contacts: [{ profile: { name: 'Ana' }, wa_id: '5511912345678' }],
        messages: [
          { from: '5511912345678', id: 'm1', timestamp: '1764590400', type: 'text', text: { body: 'Olá' }, context: { id: 'out1' } },
          { from: '5511912345678', id: 'm2', timestamp: '1764590401', type: 'image', image: { id: 'media1', mime_type: 'image/jpeg', caption: 'comprovante' } },
          { from: '5511912345678', id: 'm3', timestamp: '1764590402', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'yes', title: 'Sim' } } },
          { from: '5511912345678', id: 'm4', timestamp: '1764590403', type: 'reaction', reaction: { message_id: 'out1', emoji: '👍' } },
          { from: '5511912345678', id: 'm5', timestamp: '1764590404', type: 'ephemeral' }
        ],
        statuses: [{ id: 'out1', status: 'failed', timestamp: '1764590405', recipient_id: '5511912345678', errors: [{ code: 131047, title: 'Re-engagement message' }] }]
      })
    )
    expect(events.map(e => (e.kind === 'message' ? e.content.type : e.status))).toEqual(['text', 'media', 'reply', 'reaction', 'unsupported', 'failed'])
    expect(events[0]).toMatchObject({ channelId: PHONE_ID, contactName: 'Ana', replyToMessageId: 'out1', at: new Date(1764590400 * 1000) })
    expect(events[1]).toMatchObject({ content: { mediaType: 'image', mediaId: 'media1', caption: 'comprovante' } })
    expect(events[5]).toMatchObject({ error: { code: 131047 } })
    expect(parseWebhook({ object: 'page', entry: [] })).toEqual([])
    expect(parseWebhook(null)).toEqual([])
  })
})

describe('WhatsAppCloudClient', () => {
  function client(response: { status?: number; body: unknown } | Error) {
    const calls: Array<{ url: string; body: any }> = []
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined })
      if (response instanceof Error) throw response
      return new Response(JSON.stringify(response.body), { status: response.status ?? 200 })
    }) as unknown as typeof fetch
    return { calls, api: new WhatsAppCloudClient({ accessToken: 't', phoneNumberId: PHONE_ID, fetch: fetchFn }) }
  }

  it('builds text, template and media requests', async () => {
    const ok = { body: { messages: [{ id: 'wamid.X' }] } }
    const a = client(ok)
    expect(await a.api.send('+55 (11) 91234-5678', { type: 'text', text: 'Olá' }, { replyToMessageId: 'm1' })).toBe('wamid.X')
    expect(a.calls[0]).toEqual({
      url: `https://graph.facebook.com/v21.0/${PHONE_ID}/messages`,
      body: { messaging_product: 'whatsapp', recipient_type: 'individual', to: '5511912345678', context: { message_id: 'm1' }, type: 'text', text: { body: 'Olá', preview_url: false } }
    })
    await a.api.send('5511912345678', { type: 'template', name: 'retomar_conversa', language: 'pt_BR', bodyParams: ['Ana'] })
    expect(a.calls[1]!.body.template).toEqual({ name: 'retomar_conversa', language: { code: 'pt_BR' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'Ana' }] }] })
    await a.api.send('5511912345678', { type: 'media', mediaType: 'document', link: 'https://x/y.pdf', filename: 'boleto.pdf', caption: 'Segue' })
    expect(a.calls[2]!.body).toMatchObject({ type: 'document', document: { link: 'https://x/y.pdf', filename: 'boleto.pdf', caption: 'Segue' } })
    await expect(a.api.send('1', { type: 'media', mediaType: 'image' })).rejects.toMatchObject({ kind: 'invalid' })
  })

  it.each([
    [{ status: 400, body: { error: { code: 131047, message: 'Re-engagement message' } } }, 'outside_window'],
    [{ status: 400, body: { error: { code: 130429, message: 'Rate limit hit' } } }, 'rate_limited'],
    [{ status: 401, body: { error: { code: 190, message: 'Token expired' } } }, 'auth'],
    [{ status: 400, body: { error: { code: 132001, message: 'Template does not exist' } } }, 'invalid'],
    [{ status: 502, body: {} }, 'unavailable'],
    [new TypeError('fetch failed'), 'unavailable']
  ])('classifies API errors (%#)', async (response, kind) => {
    const err = await client(response).api.send('1', { type: 'text', text: 'x' }).catch(e => e)
    expect(err).toBeInstanceOf(WhatsAppApiError)
    expect(err.kind).toBe(kind)
  })
})

describe('Inbox', () => {
  function setup(start = new Date('2026-12-01T12:00:00Z')) {
    const clock = { now: start }
    let seq = 0
    const store = new InMemoryInboxStore([{ id: PHONE_ID, tenantId: 'acme', name: 'Atendimento' }])
    const send = vi.fn(async () => `wamid.out${++seq}`)
    const onInbound = vi.fn()
    const inbox = new Inbox({ store, send, onInbound, assign: roundRobin(() => ['agent1', 'agent2']), now: () => clock.now, newId: () => `id${++seq}` })
    return { inbox, store, send, onInbound, clock }
  }
  const t0 = Date.parse('2026-12-01T12:00:00Z') / 1000

  it('creates the conversation, assigns it and ignores redelivered messages', async () => {
    const { inbox, store, onInbound } = setup()
    const delivery = parseWebhook(textIn('wamid.in1', '5511912345678', 'Oi, quero um orçamento', t0))
    expect(await inbox.handle(delivery)).toMatchObject({ stored: 1, duplicates: 0 })
    expect(await inbox.handle(delivery)).toMatchObject({ stored: 0, duplicates: 1 })

    const [conv] = await store.listConversations({ tenantId: 'acme' })
    expect(conv).toMatchObject({ contactName: 'Ana', unread: 1, status: 'open', assigneeId: 'agent1' })
    expect(onInbound).toHaveBeenCalledOnce()

    await inbox.handle(parseWebhook(textIn('wamid.in2', '5521988887777', 'Olá', t0)))
    const second = (await store.listConversations({ tenantId: 'acme' })).find(c => c.contactWaId === '5521988887777')
    expect(second?.assigneeId).toBe('agent2')
  })

  it('enforces the 24-hour window for free-form replies but always allows templates', async () => {
    const { inbox, store, send, clock } = setup()
    await inbox.handle(parseWebhook(textIn('wamid.in1', '5511912345678', 'Oi', t0)))
    const [conv] = await store.listConversations({ tenantId: 'acme' })

    clock.now = new Date((t0 + 23 * 3600) * 1000)
    await expect(inbox.reply(conv!.id, { type: 'text', text: 'Olá Ana!' }, 'agent1')).resolves.toMatchObject({ status: 'sent', externalId: expect.stringMatching(/^wamid\.out/) })

    clock.now = new Date((t0 + 24 * 3600) * 1000)
    await expect(inbox.reply(conv!.id, { type: 'text', text: 'Ainda aí?' })).rejects.toBeInstanceOf(OutsideServiceWindowError)
    await expect(inbox.reply(conv!.id, { type: 'template', name: 'retomar_conversa', language: 'pt_BR' })).resolves.toMatchObject({ status: 'sent' })
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('moves delivery statuses only forward and records failures', async () => {
    const { inbox, store } = setup()
    await inbox.handle(parseWebhook(textIn('wamid.in1', '5511912345678', 'Oi', t0)))
    const [conv] = await store.listConversations({ tenantId: 'acme' })
    const sent = await inbox.reply(conv!.id, { type: 'text', text: 'Olá' })

    await inbox.handle(parseWebhook(status(sent.externalId!, 'read', t0 + 10)))
    const late = await inbox.handle(parseWebhook(status(sent.externalId!, 'delivered', t0 + 5)))
    expect(late).toMatchObject({ statuses: 0, ignored: 1 })
    expect((await store.findMessageByExternalId(sent.externalId!))?.status).toBe('read')
  })

  it('keeps a failed send visible on the conversation', async () => {
    const { inbox, store, send } = setup()
    await inbox.handle(parseWebhook(textIn('wamid.in1', '5511912345678', 'Oi', t0)))
    const [conv] = await store.listConversations({ tenantId: 'acme' })
    send.mockRejectedValueOnce(Object.assign(new Error('Rate limit hit'), { code: 130429 }))

    await expect(inbox.reply(conv!.id, { type: 'text', text: 'Olá' })).rejects.toThrow('Rate limit hit')
    const out = (await store.listMessages(conv!.id)).find(m => m.direction === 'out')
    expect(out).toMatchObject({ status: 'failed', error: { code: 130429 } })
  })

  it('reopens resolved conversations, tracks unread, tags and ignores unknown channels', async () => {
    const { inbox, store } = setup()
    await inbox.handle(parseWebhook(textIn('wamid.in1', '5511912345678', 'Oi', t0)))
    const [conv] = await store.listConversations({ tenantId: 'acme' })
    await inbox.markRead(conv!.id)
    await inbox.setStatus(conv!.id, 'resolved')
    await inbox.tag(conv!.id, ['orçamento', ' vip '], [])

    await inbox.handle(parseWebhook(textIn('wamid.in2', '5511912345678', 'Esqueci uma coisa', t0 + 60)))
    expect(await store.getConversation(conv!.id)).toMatchObject({ status: 'open', unread: 1, tags: ['orçamento', 'vip'] })

    const other = textIn('wamid.in3', '5511912345678', 'x', t0)
    ;(other.entry[0]!.changes[0]!.value.metadata as { phone_number_id: string }).phone_number_id = 'unknown'
    expect(await inbox.handle(parseWebhook(other))).toMatchObject({ stored: 0, ignored: 1 })
  })
})

describe('quick replies', () => {
  it('renders variables and refuses to send a gap', () => {
    expect(renderQuickReply('Olá {{nome}}, aqui é {{ atendente }}.', { nome: 'Ana', atendente: 'Bruno' })).toBe('Olá Ana, aqui é Bruno.')
    expect(() => renderQuickReply('Olá {{nome}}!', { nome: ' ' })).toThrow(MissingVariableError)
  })

  it('finds shortcuts exactly first, then by prefix', () => {
    const replies = [{ shortcut: '/orcamento', text: 'a' }, { shortcut: '/ola', text: 'b' }, { shortcut: '/olatarde', text: 'c' }]
    expect(findQuickReplies(replies, 'ola').map(r => r.shortcut)).toEqual(['/ola', '/olatarde'])
    expect(findQuickReplies(replies, '/o').map(r => r.shortcut)).toEqual(['/ola', '/olatarde', '/orcamento'])
  })
})
