import type { ChainEntry, Effort, JsonSchema } from './types.js'

/**
 * Everything that defines one AI job in your product. Versioned so you can
 * compare quality and cost between prompt revisions in your usage data.
 */
export interface TaskDefinition<T> {
  name: string
  version: string
  /** Ordered: first entry is preferred, the rest are fallbacks. */
  chain: ChainEntry[]
  system?: string
  /** Request structured JSON output matching this schema. */
  schema?: JsonSchema
  /**
   * Turn the provider's output into your domain type. Receives parsed JSON
   * when `schema` is set, otherwise the raw text. Throw to reject the output —
   * the router retries once, then falls back. Works with zod (`Schema.parse`),
   * class-validator, valibot or hand-written checks.
   */
  parse?: (output: unknown) => T
  maxOutputTokens?: number
  timeoutMs?: number
  attemptsPerProvider?: number
  effort?: Effort
}

export function defineTask<T = unknown>(definition: TaskDefinition<T>): TaskDefinition<T> {
  if (!definition.chain.length) throw new Error(`Task ${definition.name} has an empty chain.`)
  return definition
}
