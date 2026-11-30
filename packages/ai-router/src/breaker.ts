export type CircuitState = 'closed' | 'open' | 'half_open'

export interface CircuitSnapshot {
  state: CircuitState
  consecutiveFailures: number
  openedAt?: number
}

/**
 * Storage-agnostic circuit breaker, keyed by "provider:model".
 * Async so a shared store (Redis, a database row) can back it when the
 * service runs on more than one instance.
 */
export interface CircuitBreaker {
  /** May this key be called now? Claims the single half-open trial slot when the cooldown has passed. */
  tryAcquire(key: string): Promise<boolean>
  onSuccess(key: string): Promise<void>
  onFailure(key: string): Promise<void>
  /** Give back a half-open trial slot that was claimed but never reached the provider. */
  release(key: string): Promise<void>
  snapshot(): Promise<Record<string, CircuitSnapshot>>
}

export interface InMemoryBreakerOptions {
  /** Consecutive failures that open the circuit. Default 3. */
  failureThreshold?: number
  /** How long an open circuit rejects calls before allowing one trial. Default 60s. */
  cooldownMs?: number
  now?: () => number
}

interface Entry {
  failures: number
  openedAt?: number
  trialInFlight: boolean
}

/** Single-process implementation. Swap for a shared store when you scale out. */
export class InMemoryCircuitBreaker implements CircuitBreaker {
  private readonly entries = new Map<string, Entry>()
  private readonly threshold: number
  private readonly cooldownMs: number
  private readonly now: () => number

  constructor(options: InMemoryBreakerOptions = {}) {
    this.threshold = options.failureThreshold ?? 3
    this.cooldownMs = options.cooldownMs ?? 60_000
    this.now = options.now ?? Date.now
  }

  private entry(key: string): Entry {
    let e = this.entries.get(key)
    if (!e) {
      e = { failures: 0, trialInFlight: false }
      this.entries.set(key, e)
    }
    return e
  }

  async tryAcquire(key: string): Promise<boolean> {
    const e = this.entry(key)
    if (e.openedAt === undefined) return true
    if (this.now() - e.openedAt < this.cooldownMs) return false
    if (e.trialInFlight) return false
    e.trialInFlight = true
    return true
  }

  async onSuccess(key: string): Promise<void> {
    this.entries.set(key, { failures: 0, trialInFlight: false })
  }

  async onFailure(key: string): Promise<void> {
    const e = this.entry(key)
    e.failures += 1
    // A failed trial re-opens immediately; otherwise wait for the threshold.
    if (e.trialInFlight || e.failures >= this.threshold) {
      e.openedAt = this.now()
      e.trialInFlight = false
    }
  }

  async release(key: string): Promise<void> {
    this.entry(key).trialInFlight = false
  }

  async snapshot(): Promise<Record<string, CircuitSnapshot>> {
    const out: Record<string, CircuitSnapshot> = {}
    for (const [key, e] of this.entries) {
      const state: CircuitState =
        e.openedAt === undefined ? 'closed' : e.trialInFlight ? 'half_open' : 'open'
      out[key] = { state, consecutiveFailures: e.failures, openedAt: e.openedAt }
    }
    return out
  }
}
