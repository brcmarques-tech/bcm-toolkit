import type { PaymentGateway } from './gateway.js'
import type { Charge, GatewayEvent, WebhookRequest } from './types.js'

/**
 * Remembers which events were handled. `claim` must be atomic (a unique
 * insert, Redis SET NX…) so two deliveries of the same event racing each
 * other can't both run the handler.
 *
 * A claim is a lease: if the worker dies between `claim` and
 * `complete`/`release`, the claim must expire (e.g. after a few minutes)
 * or every redelivery of that event would be answered "busy" forever.
 */
export interface ProcessedEventStore {
  /** 'claimed' = you may process it now; 'done' = already handled; 'busy' = another worker is on it. */
  claim(eventId: string): Promise<'claimed' | 'done' | 'busy'>
  /** Handler finished: never process this event again. */
  complete(eventId: string): Promise<void>
  /** Handler failed: forget the claim so the gateway's retry can process it. */
  release(eventId: string): Promise<void>
}

export class InMemoryProcessedEventStore implements ProcessedEventStore {
  private readonly state = new Map<string, { status: 'busy' | 'done'; since: number }>()
  private readonly leaseMs: number
  private readonly now: () => number

  /** `leaseMs`: how long a claim blocks other workers before it is considered abandoned. Default 5 minutes. */
  constructor(options: { leaseMs?: number; now?: () => number } = {}) {
    this.leaseMs = options.leaseMs ?? 5 * 60_000
    this.now = options.now ?? Date.now
  }

  async claim(eventId: string) {
    const current = this.state.get(eventId)
    if (current?.status === 'done') return 'done' as const
    if (current?.status === 'busy' && this.now() - current.since < this.leaseMs) return 'busy' as const
    this.state.set(eventId, { status: 'busy', since: this.now() })
    return 'claimed' as const
  }
  async complete(eventId: string) {
    this.state.set(eventId, { status: 'done', since: this.now() })
  }
  async release(eventId: string) {
    if (this.state.get(eventId)?.status === 'busy') this.state.delete(eventId)
  }
}

export interface WebhookContext {
  event: GatewayEvent
  /** Charge state to act on: re-fetched from the gateway when `confirmWithGateway` is on. */
  charge?: Charge
}

export interface WebhookProcessorOptions {
  gateway: PaymentGateway
  store: ProcessedEventStore
  /** Runs once per event. Throw to have the gateway redeliver it later. */
  onEvent(context: WebhookContext): Promise<void> | void
  /**
   * Fetch the charge from the gateway instead of trusting the webhook body.
   * Costs one API call per event; protects against forged or stale bodies.
   * Default true.
   */
  confirmWithGateway?: boolean
}

export type WebhookOutcome =
  | { status: 'processed'; eventId: string }
  | { status: 'duplicate'; eventId: string }
  | { status: 'in_progress'; eventId: string }
  | { status: 'ignored' }
  | { status: 'unauthorized' }

/** HTTP status to answer the gateway with, for each outcome. */
export function httpStatusFor(outcome: WebhookOutcome): number {
  switch (outcome.status) {
    case 'unauthorized':
      return 401
    case 'in_progress':
      return 409 // ask for a redelivery later
    default:
      return 200
  }
}

/**
 * Authenticate → translate → deduplicate → confirm → handle, in that order.
 * An event is only marked done after the handler succeeds, so a crash or a
 * thrown error leaves it eligible for the gateway's next delivery attempt.
 */
export class WebhookProcessor {
  constructor(private readonly options: WebhookProcessorOptions) {}

  async handle(request: WebhookRequest): Promise<WebhookOutcome> {
    const { gateway, store } = this.options
    if (!gateway.authenticateWebhook(request)) return { status: 'unauthorized' }

    const event = gateway.parseWebhook(request)
    if (!event) return { status: 'ignored' }

    const claim = await store.claim(event.id)
    if (claim === 'done') return { status: 'duplicate', eventId: event.id }
    if (claim === 'busy') return { status: 'in_progress', eventId: event.id }

    try {
      let charge = event.charge
      if (event.kind === 'charge' && this.options.confirmWithGateway !== false) {
        charge = await gateway.getCharge(event.resourceId)
      }
      await this.options.onEvent({ event, charge })
    } catch (err) {
      await store.release(event.id)
      throw err
    }
    await store.complete(event.id)
    return { status: 'processed', eventId: event.id }
  }
}
