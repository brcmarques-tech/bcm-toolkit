import type { AiErrorKind } from './errors.js'
import type { TokenUsage } from './types.js'

/** One row per attempt — successful or not — so every billed token is accounted for. */
export interface UsageEvent {
  task: string
  taskVersion: string
  provider: string
  model: string
  tenantId?: string
  correlationId: string
  /** 1-based attempt number on this provider:model. */
  attempt: number
  ok: boolean
  errorKind?: AiErrorKind
  usage: TokenUsage
  costUsd: number
  latencyMs: number
  /** First chain entry that was skipped or failed before this one, if any. */
  fallbackFrom?: string
  at: Date
}

/** Where usage goes: a table, a queue, a metrics pipeline. */
export interface UsageSink {
  record(event: UsageEvent): void | Promise<void>
}

export const noopUsageSink: UsageSink = { record() {} }

/** Keeps events in an array. Handy for tests and dashboards in development. */
export class MemoryUsageSink implements UsageSink {
  readonly events: UsageEvent[] = []
  record(event: UsageEvent): void {
    this.events.push(event)
  }
  totalCostUsd(filter: (e: UsageEvent) => boolean = () => true): number {
    return this.events.filter(filter).reduce((sum, e) => sum + e.costUsd, 0)
  }
}
