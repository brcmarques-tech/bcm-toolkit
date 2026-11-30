import type { TokenUsage } from './types.js'

/** USD per million tokens. */
export interface ModelPrice {
  input: number
  output: number
  /** Price of tokens read from a prompt cache. Defaults to `input`. */
  cachedInput?: number
  /** Price of tokens written to a prompt cache. Defaults to `input`. */
  cacheWrite?: number
}

/**
 * Keyed by "provider:model". Prices change often and differ per contract,
 * so the library ships none: pass your own table.
 */
export type PriceTable = Record<string, ModelPrice>

export function costUsd(price: ModelPrice | undefined, usage: TokenUsage): number {
  if (!price) return 0
  const cached = usage.cachedInputTokens
  const written = usage.cacheWriteTokens
  const plainInput = Math.max(0, usage.inputTokens - cached - written)
  const total =
    plainInput * price.input +
    cached * (price.cachedInput ?? price.input) +
    written * (price.cacheWrite ?? price.input) +
    usage.outputTokens * price.output
  return total / 1_000_000
}
