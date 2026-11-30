import type { TokenUsage } from './types.js'

/**
 * What the router does with each kind:
 * - transient:       retry the same model with backoff, then fall back
 * - invalid_output:  retry once (unless truncated), then fall back
 * - config:          fall back immediately; counts against the circuit breaker
 * - input_rejected:  fall back immediately; the provider is healthy, the input was the problem
 * - refused:         fall back immediately; the provider is healthy
 * - budget_exceeded: stop — no provider should be tried
 * - exhausted:       every entry in the chain failed
 */
export type AiErrorKind =
  | 'transient'
  | 'invalid_output'
  | 'config'
  | 'input_rejected'
  | 'refused'
  | 'budget_exceeded'
  | 'exhausted'

export class AiError extends Error {
  /** Tokens billed for a response that was received but rejected. */
  usage?: TokenUsage

  constructor(
    readonly kind: AiErrorKind,
    message: string,
    options?: { cause?: unknown; usage?: TokenUsage }
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = new.target.name
    this.usage = options?.usage
  }
}

export class TransientError extends AiError {
  constructor(message: string, options?: { cause?: unknown; usage?: TokenUsage }) {
    super('transient', message, options)
  }
}

export class InvalidOutputError extends AiError {
  constructor(
    message: string,
    options?: { cause?: unknown; usage?: TokenUsage; truncated?: boolean }
  ) {
    super('invalid_output', message, options)
    this.truncated = options?.truncated ?? false
  }
  readonly truncated: boolean
}

export class ConfigError extends AiError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('config', message, options)
  }
}

export class InputRejectedError extends AiError {
  constructor(message: string, options?: { cause?: unknown; usage?: TokenUsage }) {
    super('input_rejected', message, options)
  }
}

export class RefusedError extends AiError {
  constructor(message: string, options?: { cause?: unknown; usage?: TokenUsage }) {
    super('refused', message, options)
  }
}

export class BudgetExceededError extends AiError {
  constructor(message: string, readonly scope: string) {
    super('budget_exceeded', message)
  }
}

export interface AttemptFailure {
  provider: string
  model: string
  attempt: number
  kind: AiErrorKind | 'breaker_open'
  message: string
}

export class ExhaustedError extends AiError {
  constructor(message: string, readonly failures: AttemptFailure[]) {
    super('exhausted', message)
  }
}

/**
 * Maps an HTTP-ish failure from any SDK to an AiError. SDK errors from
 * Anthropic, OpenAI and Google all expose a numeric `status`; network
 * failures and aborts don't.
 */
export function classifyProviderError(err: unknown, provider: string): AiError {
  if (err instanceof AiError) return err
  const status = typeof (err as { status?: unknown })?.status === 'number'
    ? (err as { status: number }).status
    : undefined
  const detail = err instanceof Error ? err.message : String(err)
  const message = `[${provider}] ${status ? `HTTP ${status}: ` : ''}${detail}`.slice(0, 500)

  if (status === undefined) return new TransientError(message, { cause: err })
  if (status === 408 || status === 409 || status === 429 || status >= 500) {
    return new TransientError(message, { cause: err })
  }
  if (status === 401 || status === 403 || status === 404) {
    return new ConfigError(message, { cause: err })
  }
  // 400, 413, 422…: usually the payload (too large, unsupported schema)
  return new InputRejectedError(message, { cause: err })
}
