import { BudgetExceededError } from './errors.js'

/**
 * A hold on part of a spending limit, taken before a call and settled after.
 * Reserving first means concurrent requests see each other's in-flight cost,
 * so ten parallel calls can't all pass a check that only one of them fits.
 */
export interface Reservation {
  /** Replace the hold with what the call actually cost. */
  commit(actualUsd: number): Promise<void>
  /** Drop the hold (call never billed). Safe to call after commit; then it's a no-op. */
  release(): Promise<void>
}

export interface BudgetGuard {
  /** Throws BudgetExceededError when the estimate doesn't fit. tenantId is undefined for system calls. */
  reserve(tenantId: string | undefined, estimateUsd: number): Promise<Reservation>
}

/** No limits. The default. */
export const unlimitedBudget: BudgetGuard = {
  async reserve() {
    return { async commit() {}, async release() {} }
  }
}

export interface InMemoryBudgetOptions {
  /** Ceiling per tenant, in USD. */
  perTenantUsd?: number
  /** Ceiling across all tenants and system calls, in USD. */
  globalUsd?: number
  /** Override the ceiling for specific tenants. */
  tenantOverridesUsd?: Record<string, number>
}

/**
 * Process-local spend tracking for a single window. Call reset() from your
 * scheduler at the start of each billing period, or implement BudgetGuard
 * on top of your database for persistence.
 */
export class InMemoryBudget implements BudgetGuard {
  private spent = new Map<string, number>()
  private held = new Map<string, number>()
  private globalSpent = 0
  private globalHeld = 0

  constructor(private readonly options: InMemoryBudgetOptions = {}) {}

  private limitFor(tenantId: string): number | undefined {
    return this.options.tenantOverridesUsd?.[tenantId] ?? this.options.perTenantUsd
  }

  async reserve(tenantId: string | undefined, estimateUsd: number): Promise<Reservation> {
    const { globalUsd } = this.options
    if (globalUsd !== undefined && this.globalSpent + this.globalHeld + estimateUsd > globalUsd) {
      throw new BudgetExceededError('Global AI budget reached.', 'global')
    }
    if (tenantId !== undefined) {
      const limit = this.limitFor(tenantId)
      const used = (this.spent.get(tenantId) ?? 0) + (this.held.get(tenantId) ?? 0)
      if (limit !== undefined && used + estimateUsd > limit) {
        throw new BudgetExceededError(`AI budget reached for tenant ${tenantId}.`, `tenant:${tenantId}`)
      }
    }

    this.globalHeld += estimateUsd
    if (tenantId !== undefined) this.held.set(tenantId, (this.held.get(tenantId) ?? 0) + estimateUsd)

    let open = true
    const drop = () => {
      if (!open) return false
      open = false
      this.globalHeld -= estimateUsd
      if (tenantId !== undefined) this.held.set(tenantId, (this.held.get(tenantId) ?? 0) - estimateUsd)
      return true
    }
    return {
      commit: async (actualUsd: number) => {
        if (!drop()) return
        this.globalSpent += actualUsd
        if (tenantId !== undefined) this.spent.set(tenantId, (this.spent.get(tenantId) ?? 0) + actualUsd)
      },
      release: async () => {
        drop()
      }
    }
  }

  /** Spent + currently held, in USD. */
  usage(tenantId?: string): { spentUsd: number; heldUsd: number } {
    if (tenantId === undefined) return { spentUsd: this.globalSpent, heldUsd: this.globalHeld }
    return { spentUsd: this.spent.get(tenantId) ?? 0, heldUsd: this.held.get(tenantId) ?? 0 }
  }

  reset(): void {
    this.spent.clear()
    this.globalSpent = 0
  }
}
