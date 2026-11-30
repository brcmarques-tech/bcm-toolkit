/** A single chat turn. System instructions travel separately (see GenerateRequest.system). */
export interface Message {
  role: 'user' | 'assistant'
  content: string
}

/** Binary or textual material sent alongside the last user message. */
export type Attachment =
  | { type: 'text'; text: string; label?: string }
  | { type: 'image'; mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; base64: string }
  | { type: 'pdf'; base64: string; filename?: string }

/** Plain JSON Schema object. Each provider adapter translates it to its own structured-output feature. */
export type JsonSchema = Record<string, unknown>

/** How much reasoning the model may spend. Adapters map it to their provider's knob or ignore it. */
export type Effort = 'low' | 'medium' | 'high'

export interface TokenUsage {
  /** All input tokens, including those read from or written to a prompt cache. */
  inputTokens: number
  /** Portion of inputTokens served from a prompt cache. */
  cachedInputTokens: number
  /** Portion of inputTokens written to a prompt cache on this call. */
  cacheWriteTokens: number
  /** All output tokens, including hidden reasoning tokens billed as output. */
  outputTokens: number
}

export const emptyUsage = (): TokenUsage => ({
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0
})

export interface GenerateRequest {
  model: string
  system?: string
  messages: Message[]
  attachments?: Attachment[]
  /** When present, the provider is asked for JSON matching this schema. */
  schema?: JsonSchema
  maxOutputTokens: number
  timeoutMs: number
  effort?: Effort
  /** Aborted by the router when the per-attempt timeout fires. */
  signal?: AbortSignal
}

export type StopReason = 'complete' | 'truncated' | 'refused'

export interface GenerateResult {
  text: string
  /** Parsed JSON when a schema was requested. */
  json?: unknown
  usage: TokenUsage
  stopReason: StopReason
  /** Model id echoed by the provider (may differ from the requested alias). */
  model: string
  latencyMs: number
}

/**
 * The port every provider adapter implements. Adapters must throw AiError
 * subclasses (see errors.ts) so the router can decide between retrying,
 * falling back and giving up.
 */
export interface Provider {
  readonly name: string
  generate(request: GenerateRequest): Promise<GenerateResult>
}

export interface ChainEntry {
  provider: string
  model: string
}

export const chainKey = (entry: ChainEntry): string => `${entry.provider}:${entry.model}`
