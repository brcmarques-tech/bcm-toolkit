/**
 * Lifecycle of a charge, independent of gateway vocabulary.
 *
 *   pending ──► authorized ──► paid ──► partially_refunded ──► refunded
 *      │            │            │                │
 *      ├──► failed  └──► canceled └──► chargedback ◄┘
 *      └──► canceled
 *
 * Webhooks arrive late, twice and out of order. `nextStatus` only ever moves
 * a charge forward, so a delayed "pending" can't undo a "paid".
 */
export type ChargeStatus =
  | 'pending'
  | 'authorized'
  | 'paid'
  | 'failed'
  | 'canceled'
  | 'partially_refunded'
  | 'refunded'
  | 'chargedback'

const TRANSITIONS: Record<ChargeStatus, readonly ChargeStatus[]> = {
  pending: ['authorized', 'paid', 'failed', 'canceled'],
  authorized: ['paid', 'canceled', 'failed'],
  paid: ['partially_refunded', 'refunded', 'chargedback'],
  partially_refunded: ['partially_refunded', 'refunded', 'chargedback'],
  failed: [],
  canceled: [],
  refunded: [],
  chargedback: []
}

export const isFinal = (status: ChargeStatus): boolean => TRANSITIONS[status].length === 0

export function canTransition(from: ChargeStatus, to: ChargeStatus): boolean {
  return TRANSITIONS[from].includes(to)
}

export interface StatusDecision {
  status: ChargeStatus
  changed: boolean
  /** The incoming status was ignored because it is stale or not reachable from the current one. */
  ignored: boolean
}

/**
 * Decides what the local status becomes when the gateway reports `incoming`.
 * A partial refund may repeat (several partial refunds in a row).
 */
export function nextStatus(current: ChargeStatus | undefined, incoming: ChargeStatus): StatusDecision {
  if (current === undefined) return { status: incoming, changed: true, ignored: false }
  if (current === incoming && incoming !== 'partially_refunded') return { status: current, changed: false, ignored: false }
  if (canTransition(current, incoming)) return { status: incoming, changed: true, ignored: false }
  return { status: current, changed: false, ignored: true }
}
