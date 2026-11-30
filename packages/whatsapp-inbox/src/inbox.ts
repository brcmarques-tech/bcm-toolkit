import { randomUUID } from 'node:crypto'

import type { OutboundMessage } from './cloud-api.js'
import type { DeliveryStatus, InboundContent, WebhookEvent } from './webhook.js'

export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000

export interface Channel {
  /** WhatsApp phone_number_id. */
  id: string
  tenantId: string
  name: string
}

export type ConversationStatus = 'open' | 'pending' | 'resolved'

export interface Conversation {
  id: string
  tenantId: string
  channelId: string
  /** Customer's WhatsApp id. */
  contactWaId: string
  contactName?: string
  status: ConversationStatus
  assigneeId?: string
  tags: string[]
  /** Last message from the customer: opens the 24-hour window for free-form replies. */
  lastInboundAt?: Date
  lastMessageAt: Date
  /** Inbound messages since an agent last opened the conversation. */
  unread: number
  createdAt: Date
}

export type MessageStatus = 'pending' | DeliveryStatus

export interface Message {
  id: string
  conversationId: string
  direction: 'in' | 'out'
  /** wamid… from WhatsApp. Inbound: always set; outbound: set once the API accepts it. */
  externalId?: string
  content: InboundContent | OutboundMessage
  status: MessageStatus
  error?: { code: number; title: string }
  senderId?: string
  at: Date
}

export interface InboxStore {
  getChannel(id: string): Promise<Channel | undefined>
  findConversation(channelId: string, contactWaId: string): Promise<Conversation | undefined>
  getConversation(id: string): Promise<Conversation | undefined>
  saveConversation(c: Conversation): Promise<void>
  listConversations(q: { tenantId: string; status?: ConversationStatus; assigneeId?: string }): Promise<Conversation[]>
  /** Inserts unless a message with the same externalId exists; returns false for duplicates. Make it a unique index. */
  insertMessage(m: Message): Promise<boolean>
  findMessageByExternalId(externalId: string): Promise<Message | undefined>
  saveMessage(m: Message): Promise<void>
  listMessages(conversationId: string): Promise<Message[]>
}

export class InMemoryInboxStore implements InboxStore {
  private channels = new Map<string, Channel>()
  private conversations = new Map<string, Conversation>()
  private messages = new Map<string, Message>()
  constructor(channels: Channel[] = []) {
    for (const c of channels) this.channels.set(c.id, c)
  }
  async getChannel(id: string) {
    return this.channels.get(id)
  }
  async findConversation(channelId: string, wa: string) {
    const c = [...this.conversations.values()].find(c => c.channelId === channelId && c.contactWaId === wa)
    return c && structuredClone(c)
  }
  async getConversation(id: string) {
    const c = this.conversations.get(id)
    return c && structuredClone(c)
  }
  async saveConversation(c: Conversation) {
    this.conversations.set(c.id, structuredClone(c))
  }
  async listConversations(q: { tenantId: string; status?: ConversationStatus; assigneeId?: string }) {
    return [...this.conversations.values()]
      .filter(c => c.tenantId === q.tenantId && (!q.status || c.status === q.status) && (!q.assigneeId || c.assigneeId === q.assigneeId))
      .sort((a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime())
      .map(c => structuredClone(c))
  }
  async insertMessage(m: Message) {
    if (m.externalId && [...this.messages.values()].some(x => x.externalId === m.externalId)) return false
    this.messages.set(m.id, structuredClone(m))
    return true
  }
  async findMessageByExternalId(id: string) {
    const m = [...this.messages.values()].find(x => x.externalId === id)
    return m && structuredClone(m)
  }
  async saveMessage(m: Message) {
    this.messages.set(m.id, structuredClone(m))
  }
  async listMessages(conversationId: string) {
    return [...this.messages.values()].filter(m => m.conversationId === conversationId).sort((a, b) => a.at.getTime() - b.at.getTime()).map(m => structuredClone(m))
  }
}

/** Sends through the channel's Cloud API client. Lets you route per tenant and mock in tests. */
export type Sender = (channelId: string, to: string, message: OutboundMessage) => Promise<string>

/** Chooses who gets a new conversation. Return undefined to leave it unassigned. */
export type AssignmentPolicy = (input: { tenantId: string; conversation: Conversation }) => Promise<string | undefined> | string | undefined

/** Rotates through the agents currently available. */
export function roundRobin(availableAgents: (tenantId: string) => string[] | Promise<string[]>): AssignmentPolicy {
  const cursor = new Map<string, number>()
  return async ({ tenantId }) => {
    const agents = await availableAgents(tenantId)
    if (!agents.length) return undefined
    const i = (cursor.get(tenantId) ?? -1) + 1
    cursor.set(tenantId, i % agents.length)
    return agents[i % agents.length]
  }
}

const STATUS_RANK: Record<MessageStatus, number> = { pending: 0, sent: 1, delivered: 2, read: 3, failed: 4 }

export class OutsideServiceWindowError extends Error {
  constructor(readonly conversationId: string) {
    super('More than 24 hours since the customer last wrote: send an approved template instead.')
    this.name = 'OutsideServiceWindowError'
  }
}

export interface InboxOptions {
  store: InboxStore
  send: Sender
  assign?: AssignmentPolicy
  now?: () => Date
  newId?: () => string
  /** Called for every stored inbound message (push to the agents' screens, notify, trigger bots…). */
  onInbound?: (conversation: Conversation, message: Message) => void | Promise<void>
}

export class Inbox {
  private readonly now: () => Date
  private readonly newId: () => string

  constructor(private readonly options: InboxOptions) {
    this.now = options.now ?? (() => new Date())
    this.newId = options.newId ?? randomUUID
  }

  /**
   * Applies parsed webhook events. Safe to call with redelivered webhooks:
   * a message already stored is ignored, and delivery statuses only move
   * forward (a late "delivered" never overrides "read").
   */
  async handle(events: WebhookEvent[]): Promise<{ stored: number; duplicates: number; statuses: number; ignored: number }> {
    const result = { stored: 0, duplicates: 0, statuses: 0, ignored: 0 }
    for (const e of events) {
      if (e.kind === 'status') {
        if (await this.applyStatus(e.messageId, e.status, e.error)) result.statuses++
        else result.ignored++
        continue
      }
      const channel = await this.options.store.getChannel(e.channelId)
      if (!channel) {
        result.ignored++
        continue
      }
      const conversation = await this.conversationFor(channel, e.from, e.contactName)
      const message: Message = { id: this.newId(), conversationId: conversation.id, direction: 'in', externalId: e.messageId, content: e.content, status: 'delivered', at: e.at }
      if (!(await this.options.store.insertMessage(message))) {
        result.duplicates++
        continue
      }
      conversation.lastInboundAt = maxDate(conversation.lastInboundAt, e.at)
      conversation.lastMessageAt = maxDate(conversation.lastMessageAt, e.at)!
      conversation.unread += 1
      // A customer writing again reopens a resolved conversation.
      if (conversation.status === 'resolved') conversation.status = 'open'
      if (e.contactName) conversation.contactName = e.contactName
      await this.options.store.saveConversation(conversation)
      result.stored++
      await this.options.onInbound?.(conversation, message)
    }
    return result
  }

  /** True while free-form messages are allowed (within 24 h of the customer's last message). */
  canReplyFreely(conversation: Pick<Conversation, 'lastInboundAt'>, at = this.now()): boolean {
    return !!conversation.lastInboundAt && at.getTime() - conversation.lastInboundAt.getTime() < SERVICE_WINDOW_MS
  }

  /**
   * Sends a message from an agent. Free-form content outside the 24-hour
   * window is refused before calling the API; templates are always allowed.
   * The message is stored first as 'pending' so it shows up immediately and
   * a failure is recorded on it.
   */
  async reply(conversationId: string, message: OutboundMessage, agentId?: string): Promise<Message> {
    const conversation = await this.requireConversation(conversationId)
    if (message.type !== 'template' && !this.canReplyFreely(conversation)) throw new OutsideServiceWindowError(conversationId)

    const stored: Message = { id: this.newId(), conversationId, direction: 'out', content: message, status: 'pending', senderId: agentId, at: this.now() }
    await this.options.store.insertMessage(stored)
    try {
      stored.externalId = await this.options.send(conversation.channelId, conversation.contactWaId, message)
      stored.status = 'sent'
    } catch (err) {
      stored.status = 'failed'
      stored.error = { code: (err as { code?: number }).code ?? 0, title: (err as Error).message }
      await this.options.store.saveMessage(stored)
      throw err
    }
    await this.options.store.saveMessage(stored)
    conversation.lastMessageAt = stored.at
    if (agentId && !conversation.assigneeId) conversation.assigneeId = agentId
    if (conversation.status === 'pending') conversation.status = 'open'
    await this.options.store.saveConversation(conversation)
    return stored
  }

  async assign(conversationId: string, agentId: string | undefined): Promise<Conversation> {
    return this.update(conversationId, c => (c.assigneeId = agentId))
  }

  async setStatus(conversationId: string, status: ConversationStatus): Promise<Conversation> {
    return this.update(conversationId, c => (c.status = status))
  }

  async markRead(conversationId: string): Promise<Conversation> {
    return this.update(conversationId, c => (c.unread = 0))
  }

  async tag(conversationId: string, add: string[] = [], remove: string[] = []): Promise<Conversation> {
    return this.update(conversationId, c => {
      const tags = new Set(c.tags)
      add.map(t => t.trim()).filter(Boolean).forEach(t => tags.add(t))
      remove.forEach(t => tags.delete(t))
      c.tags = [...tags].sort()
    })
  }

  private async update(id: string, fn: (c: Conversation) => void): Promise<Conversation> {
    const c = await this.requireConversation(id)
    fn(c)
    await this.options.store.saveConversation(c)
    return c
  }

  private async requireConversation(id: string): Promise<Conversation> {
    const c = await this.options.store.getConversation(id)
    if (!c) throw new RangeError(`conversation ${id} not found`)
    return c
  }

  private async conversationFor(channel: Channel, waId: string, name?: string): Promise<Conversation> {
    const existing = await this.options.store.findConversation(channel.id, waId)
    if (existing) return existing
    const now = this.now()
    const conversation: Conversation = {
      id: this.newId(),
      tenantId: channel.tenantId,
      channelId: channel.id,
      contactWaId: waId,
      contactName: name,
      status: 'open',
      tags: [],
      lastMessageAt: now,
      unread: 0,
      createdAt: now
    }
    conversation.assigneeId = await this.options.assign?.({ tenantId: channel.tenantId, conversation })
    return conversation
  }

  private async applyStatus(externalId: string, status: DeliveryStatus, error?: { code: number; title: string }): Promise<boolean> {
    const message = await this.options.store.findMessageByExternalId(externalId)
    if (!message || message.direction !== 'out') return false
    if (STATUS_RANK[status] <= STATUS_RANK[message.status]) return false
    message.status = status
    if (error) message.error = error
    await this.options.store.saveMessage(message)
    return true
  }
}

function maxDate(a: Date | undefined, b: Date): Date {
  return !a || b > a ? b : a
}
