import { InMemoryCircuitBreaker, type CircuitBreaker, type CircuitSnapshot } from './breaker.js'
import { unlimitedBudget, type BudgetGuard } from './budget.js'
import {
  AiError,
  BudgetExceededError,
  ExhaustedError,
  InvalidOutputError,
  RefusedError,
  TransientError,
  classifyProviderError,
  type AttemptFailure
} from './errors.js'
import { costUsd, type PriceTable } from './pricing.js'
import type { TaskDefinition } from './task.js'
import {
  chainKey,
  emptyUsage,
  type Attachment,
  type ChainEntry,
  type GenerateResult,
  type Message,
  type Provider,
  type TokenUsage
} from './types.js'
import { noopUsageSink, type UsageEvent, type UsageSink } from './usage.js'

export interface RouterClock {
  now(): number
  sleep(ms: number): Promise<void>
  random(): number
}

const systemClock: RouterClock = {
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  random: () => Math.random()
}

export interface RouterHooks {
  onAttemptFailed?(failure: AttemptFailure, error: AiError): void
  onFallback?(info: { task: string; from: string; to: string; correlationId: string }): void
  onExhausted?(error: ExhaustedError, info: { task: string; correlationId: string }): void
  /** A usage sink threw. The call result is unaffected. */
  onUsageSinkError?(error: unknown, event: UsageEvent): void
}

export interface RouterOptions {
  providers: Provider[]
  breaker?: CircuitBreaker
  budget?: BudgetGuard
  usage?: UsageSink
  pricing?: PriceTable
  /** Kill switch per provider (e.g. toggled from an admin panel). Checked on every run. */
  isProviderEnabled?: (provider: string) => boolean | Promise<boolean>
  defaults?: {
    maxOutputTokens?: number
    timeoutMs?: number
    attemptsPerProvider?: number
  }
  /** Delay before retry n (0-based). Default: 300ms · 2^n plus up to 200ms jitter. */
  backoffMs?: (retryIndex: number, random: () => number) => number
  hooks?: RouterHooks
  clock?: RouterClock
}

export interface RunInput {
  messages: Message[]
  attachments?: Attachment[]
  /** Who pays: used for per-tenant budgets and usage rows. */
  tenantId?: string
  /** Ties all attempts of one logical call together in logs and usage. */
  correlationId?: string
}

export interface RunResult<T> {
  data: T
  raw: GenerateResult
  provider: string
  model: string
  /** Total attempts across the whole chain. */
  attempts: number
  /** Set when the answer did not come from the first chain entry. */
  fallbackFrom?: string
  costUsd: number
}

export interface ProbeResult {
  provider: string
  model: string
  ok: boolean
  latencyMs: number
  error?: string
}

const defaultBackoff = (retryIndex: number, random: () => number): number =>
  300 * 2 ** retryIndex + Math.floor(random() * 200)

/**
 * Runs a task against its provider chain:
 * transient failures retry with backoff on the same model, a bad or
 * truncated answer gets at most one more try, configuration and input
 * errors move straight to the next entry, and a circuit breaker per
 * provider:model keeps a failing model out of rotation for a while.
 * Every attempt is priced and reported to the usage sink, and spend is
 * reserved against the budget before each call.
 */
export class AiRouter {
  private readonly providers: Map<string, Provider>
  private readonly breaker: CircuitBreaker
  private readonly budget: BudgetGuard
  private readonly usage: UsageSink
  private readonly pricing: PriceTable
  private readonly clock: RouterClock
  private readonly backoff: (retryIndex: number, random: () => number) => number
  private readonly hooks: RouterHooks
  /** Rolling average of successful call cost per task+model, used to size reservations. */
  private readonly typicalCost = new Map<string, { avg: number; n: number }>()

  constructor(private readonly options: RouterOptions) {
    this.providers = new Map(options.providers.map(p => [p.name, p]))
    this.clock = options.clock ?? systemClock
    this.breaker = options.breaker ?? new InMemoryCircuitBreaker({ now: () => this.clock.now() })
    this.budget = options.budget ?? unlimitedBudget
    this.usage = options.usage ?? noopUsageSink
    this.pricing = options.pricing ?? {}
    this.backoff = options.backoffMs ?? defaultBackoff
    this.hooks = options.hooks ?? {}
  }

  async run<T>(task: TaskDefinition<T>, input: RunInput): Promise<RunResult<T>> {
    const correlationId = input.correlationId ?? `${task.name}:${this.clock.now()}:${Math.floor(this.clock.random() * 1e9)}`
    const maxOutputTokens = task.maxOutputTokens ?? this.options.defaults?.maxOutputTokens ?? 16_000
    const timeoutMs = task.timeoutMs ?? this.options.defaults?.timeoutMs ?? 60_000
    const maxAttempts = Math.max(1, task.attemptsPerProvider ?? this.options.defaults?.attemptsPerProvider ?? 2)

    const failures: AttemptFailure[] = []
    let fallbackFrom: string | undefined
    let totalAttempts = 0

    const fail = (entry: ChainEntry, attempt: number, error: AiError) => {
      const failure: AttemptFailure = {
        provider: entry.provider,
        model: entry.model,
        attempt,
        kind: error.kind,
        message: error.message
      }
      failures.push(failure)
      safely(() => this.hooks.onAttemptFailed?.(failure, error))
    }

    for (const entry of task.chain) {
      const key = chainKey(entry)
      const provider = this.providers.get(entry.provider)
      const skip = (kind: AttemptFailure['kind'], message: string) => {
        failures.push({ provider: entry.provider, model: entry.model, attempt: 0, kind, message })
        fallbackFrom ??= key
      }

      if (!provider) {
        skip('config', `provider "${entry.provider}" is not registered`)
        continue
      }
      if (this.options.isProviderEnabled && !(await this.options.isProviderEnabled(entry.provider))) {
        skip('config', `provider "${entry.provider}" is disabled`)
        continue
      }
      if (!(await this.breaker.tryAcquire(key))) {
        skip('breaker_open', 'circuit open')
        continue
      }

      let invalidOutputRetried = false
      let transientRetries = 0

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        totalAttempts++
        const estimate = this.estimateCost(task.name, entry, maxOutputTokens)

        let reservation
        try {
          reservation = await this.budget.reserve(input.tenantId, estimate)
        } catch (err) {
          // Never reached the provider: hand back the half-open trial, if this was one.
          await this.breaker.release(key)
          throw err instanceof AiError ? err : new BudgetExceededError(String(err), 'unknown')
        }

        const started = this.clock.now()
        let receivedUsage: TokenUsage | undefined
        // Only the provider call and output checks live in this try: a failure
        // in our own ports (budget, usage, hooks) must never be mistaken for a
        // provider failure and trigger a second, billed call.
        let raw!: GenerateResult
        let data!: T
        try {
          raw = await this.callWithTimeout(provider, {
            model: entry.model,
            system: task.system,
            messages: input.messages,
            attachments: input.attachments,
            schema: task.schema,
            maxOutputTokens,
            timeoutMs,
            effort: task.effort
          }, timeoutMs)
          receivedUsage = raw.usage

          if (raw.stopReason === 'truncated') {
            throw new InvalidOutputError(`[${key}] output hit the ${maxOutputTokens}-token limit`, {
              truncated: true,
              usage: raw.usage
            })
          }
          if (raw.stopReason === 'refused') {
            throw new RefusedError(`[${key}] model declined the request`, { usage: raw.usage })
          }

          try {
            const output = task.schema ? raw.json : raw.text
            data = task.parse ? task.parse(output) : (output as T)
          } catch (err) {
            throw new InvalidOutputError(`[${key}] output rejected by parse(): ${errorMessage(err)}`, {
              cause: err,
              usage: raw.usage
            })
          }
        } catch (thrown) {
          const error = classifyProviderError(thrown, entry.provider)
          const usage = receivedUsage ?? error.usage ?? emptyUsage()
          const cost = costUsd(this.pricing[key], usage)
          await reservation.commit(cost)
          await this.report({
            task, entry, input, correlationId, attempt, ok: false, errorKind: error.kind,
            usage, costUsd: cost, latencyMs: this.clock.now() - started, fallbackFrom
          })
          fail(entry, attempt, error)

          if (error.kind === 'transient') {
            await this.breaker.onFailure(key)
            const canRetry = attempt < maxAttempts && (await this.breaker.tryAcquire(key))
            if (!canRetry) break
            await this.clock.sleep(this.backoff(transientRetries++, this.clock.random))
            continue
          }
          if (error.kind === 'invalid_output') {
            // The provider answered, so it is healthy.
            await this.breaker.onSuccess(key)
            const truncated = error instanceof InvalidOutputError && error.truncated
            // Repeating a truncated call with the same limit just truncates again.
            if (!truncated && !invalidOutputRetried && attempt < maxAttempts) {
              invalidOutputRetried = true
              continue
            }
            break
          }
          if (error.kind === 'config') {
            await this.breaker.onFailure(key)
            break
          }
          if (error.kind === 'budget_exceeded') throw error
          // input_rejected, refused: the provider responded; try the next one.
          await this.breaker.onSuccess(key)
          break
        }

        const cost = costUsd(this.pricing[key], raw.usage)
        await reservation.commit(cost)
        await this.breaker.onSuccess(key)
        this.learnCost(task.name, entry, cost)
        await this.report({
          task, entry, input, correlationId, attempt, ok: true,
          usage: raw.usage, costUsd: cost, latencyMs: raw.latencyMs || this.clock.now() - started, fallbackFrom
        })
        if (fallbackFrom) {
          const from = fallbackFrom
          safely(() => this.hooks.onFallback?.({ task: task.name, from, to: key, correlationId }))
        }
        return { data, raw, provider: entry.provider, model: entry.model, attempts: totalAttempts, fallbackFrom, costUsd: cost }
      }
      fallbackFrom ??= key
    }

    const exhausted = new ExhaustedError(
      `No provider could complete task "${task.name}" after ${totalAttempts} attempt(s).`,
      failures
    )
    safely(() => this.hooks.onExhausted?.(exhausted, { task: task.name, correlationId }))
    throw exhausted
  }

  /** Minimal live check of one provider:model, bypassing chains, retries and budgets. Closes the breaker on success. */
  async probe(providerName: string, model: string, timeoutMs = 20_000): Promise<ProbeResult> {
    const provider = this.providers.get(providerName)
    const started = this.clock.now()
    if (!provider) return { provider: providerName, model, ok: false, latencyMs: 0, error: 'not registered' }
    try {
      const res = await this.callWithTimeout(provider, {
        model,
        system: 'Health check. Reply with the single word OK.',
        messages: [{ role: 'user', content: 'ping' }],
        maxOutputTokens: 64,
        timeoutMs
      }, timeoutMs)
      await this.breaker.onSuccess(`${providerName}:${model}`)
      return { provider: providerName, model, ok: true, latencyMs: res.latencyMs || this.clock.now() - started }
    } catch (err) {
      const error = classifyProviderError(err, providerName)
      return { provider: providerName, model, ok: false, latencyMs: this.clock.now() - started, error: `${error.kind}: ${error.message}` }
    }
  }

  circuitSnapshot(): Promise<Record<string, CircuitSnapshot>> {
    return this.breaker.snapshot()
  }

  private async callWithTimeout(provider: Provider, request: Parameters<Provider['generate']>[0], timeoutMs: number): Promise<GenerateResult> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new TransientError(`[${provider.name}] attempt timed out after ${timeoutMs}ms`))
      }, timeoutMs)
    })
    try {
      return await Promise.race([provider.generate({ ...request, signal: controller.signal }), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  private estimateCost(task: string, entry: ChainEntry, maxOutputTokens: number): number {
    const typical = this.typicalCost.get(`${task}|${chainKey(entry)}`)
    if (typical) return typical.avg
    // No history yet: assume the full output allowance is used.
    return costUsd(this.pricing[chainKey(entry)], { ...emptyUsage(), outputTokens: maxOutputTokens })
  }

  private learnCost(task: string, entry: ChainEntry, cost: number): void {
    const k = `${task}|${chainKey(entry)}`
    const prev = this.typicalCost.get(k)
    const n = Math.min((prev?.n ?? 0) + 1, 50)
    const avg = prev ? prev.avg + (cost - prev.avg) / n : cost
    this.typicalCost.set(k, { avg, n })
  }

  private async report(args: {
    task: TaskDefinition<unknown>
    entry: ChainEntry
    input: RunInput
    correlationId: string
    attempt: number
    ok: boolean
    errorKind?: AiError['kind']
    usage: TokenUsage
    costUsd: number
    latencyMs: number
    fallbackFrom?: string
  }): Promise<void> {
    const event: UsageEvent = {
      task: args.task.name,
      taskVersion: args.task.version,
      provider: args.entry.provider,
      model: args.entry.model,
      tenantId: args.input.tenantId,
      correlationId: args.correlationId,
      attempt: args.attempt,
      ok: args.ok,
      errorKind: args.errorKind,
      usage: args.usage,
      costUsd: args.costUsd,
      latencyMs: args.latencyMs,
      fallbackFrom: args.fallbackFrom,
      at: new Date(this.clock.now())
    }
    try {
      await this.usage.record(event)
    } catch (err) {
      safely(() => this.hooks.onUsageSinkError?.(err, event))
    }
  }
}

export function createRouter(options: RouterOptions): AiRouter {
  return new AiRouter(options)
}

/** Observability hooks must never change the outcome of a call. */
function safely(fn: () => void): void {
  try {
    fn()
  } catch {
    // ignored on purpose
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
