import { classifyProviderError } from '../errors.js'
import type { GenerateRequest, GenerateResult, Provider, StopReason, TokenUsage } from '../types.js'
import { lastUserIndex, parseJsonOutput, textAttachmentBody } from './shared.js'

/**
 * The subset of `@anthropic-ai/sdk` this adapter uses. Pass `new Anthropic()`;
 * the type is structural so this package doesn't depend on the SDK.
 */
export interface AnthropicClientLike {
  messages: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each SDK has its own params type
    create(body: any, options?: { signal?: AbortSignal; timeout?: number; maxRetries?: number }): Promise<unknown>
  }
}

interface AnthropicMessage {
  model: string
  stop_reason: string | null
  content: Array<{ type: string; text?: string }>
  usage: {
    input_tokens: number
    output_tokens: number
    cache_read_input_tokens?: number | null
    cache_creation_input_tokens?: number | null
  }
}

export interface AnthropicProviderOptions {
  client: AnthropicClientLike
  /** Registered name used in chains. Default "anthropic". */
  name?: string
  /** Mark the system prompt for prompt caching. Default true. */
  cacheSystemPrompt?: boolean
}

export class AnthropicProvider implements Provider {
  readonly name: string

  constructor(private readonly options: AnthropicProviderOptions) {
    this.name = options.name ?? 'anthropic'
  }

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    const started = Date.now()
    let message: AnthropicMessage
    try {
      message = (await this.options.client.messages.create(this.buildBody(req), {
        signal: req.signal,
        timeout: req.timeoutMs,
        // The router owns retries; SDK retries would multiply them.
        maxRetries: 0
      })) as AnthropicMessage
    } catch (err) {
      throw classifyProviderError(err, this.name)
    }

    const usage: TokenUsage = {
      inputTokens:
        message.usage.input_tokens +
        (message.usage.cache_read_input_tokens ?? 0) +
        (message.usage.cache_creation_input_tokens ?? 0),
      cachedInputTokens: message.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
      outputTokens: message.usage.output_tokens
    }
    const text = message.content
      .filter(block => block.type === 'text')
      .map(block => block.text ?? '')
      .join('')
    const stopReason: StopReason =
      message.stop_reason === 'max_tokens' || message.stop_reason === 'model_context_window_exceeded' ? 'truncated' : message.stop_reason === 'refusal' ? 'refused' : 'complete'

    return {
      text,
      json: req.schema && stopReason === 'complete' ? parseJsonOutput(text, this.name, usage) : undefined,
      usage,
      stopReason,
      model: message.model,
      latencyMs: Date.now() - started
    }
  }

  buildBody(req: GenerateRequest): Record<string, unknown> {
    const attachTo = lastUserIndex(req.messages)
    const messages = req.messages.map((m, i) => {
      if (i !== attachTo || !req.attachments?.length) return { role: m.role, content: m.content }
      const blocks: Record<string, unknown>[] = req.attachments.map(a => {
        if (a.type === 'image') return { type: 'image', source: { type: 'base64', media_type: a.mediaType, data: a.base64 } }
        if (a.type === 'pdf') return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: a.base64 } }
        return { type: 'text', text: textAttachmentBody(a) }
      })
      blocks.push({ type: 'text', text: m.content })
      return { role: m.role, content: blocks }
    })

    const outputConfig: Record<string, unknown> = {}
    if (req.schema) outputConfig.format = { type: 'json_schema', schema: req.schema }
    if (req.effort) outputConfig.effort = req.effort

    const body: Record<string, unknown> = { model: req.model, max_tokens: req.maxOutputTokens, messages }
    if (req.system) {
      body.system = this.options.cacheSystemPrompt === false
        ? req.system
        : [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }]
    }
    if (Object.keys(outputConfig).length) body.output_config = outputConfig
    return body
  }
}
