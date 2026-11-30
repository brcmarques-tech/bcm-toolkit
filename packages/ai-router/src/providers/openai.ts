import { classifyProviderError } from '../errors.js'
import type { GenerateRequest, GenerateResult, Provider, StopReason, TokenUsage } from '../types.js'
import { lastUserIndex, parseJsonOutput, textAttachmentBody } from './shared.js'

/** The subset of the `openai` SDK this adapter uses. Pass `new OpenAI()`. */
export interface OpenAIClientLike {
  chat: {
    completions: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each SDK has its own params type
      create(body: any, options?: { signal?: AbortSignal; timeout?: number; maxRetries?: number }): Promise<unknown>
    }
  }
}

interface ChatCompletion {
  model: string
  choices: Array<{ finish_reason: string | null; message: { content: string | null; refusal?: string | null } }>
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    prompt_tokens_details?: { cached_tokens?: number | null } | null
  }
}

export interface OpenAIProviderOptions {
  client: OpenAIClientLike
  name?: string
  /**
   * Use strict structured outputs. Requires every property listed in
   * `required` and `additionalProperties: false` at each level. Default false.
   */
  strictSchema?: boolean
  /** Send `reasoning_effort` when a task sets effort (reasoning models only). Default true. */
  sendReasoningEffort?: boolean
}

export class OpenAIProvider implements Provider {
  readonly name: string

  constructor(private readonly options: OpenAIProviderOptions) {
    this.name = options.name ?? 'openai'
  }

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    const started = Date.now()
    let completion: ChatCompletion
    try {
      completion = (await this.options.client.chat.completions.create(this.buildBody(req), {
        signal: req.signal,
        timeout: req.timeoutMs,
        maxRetries: 0
      })) as ChatCompletion
    } catch (err) {
      throw classifyProviderError(err, this.name)
    }

    const usage: TokenUsage = {
      inputTokens: completion.usage?.prompt_tokens ?? 0,
      cachedInputTokens: completion.usage?.prompt_tokens_details?.cached_tokens ?? 0,
      cacheWriteTokens: 0,
      outputTokens: completion.usage?.completion_tokens ?? 0
    }
    const choice = completion.choices[0]
    const text = choice?.message.content ?? ''
    const stopReason: StopReason =
      choice?.message.refusal || choice?.finish_reason === 'content_filter'
        ? 'refused'
        : choice?.finish_reason === 'length'
          ? 'truncated'
          : 'complete'

    return {
      text,
      json: req.schema && stopReason === 'complete' ? parseJsonOutput(text, this.name, usage) : undefined,
      usage,
      stopReason,
      model: completion.model,
      latencyMs: Date.now() - started
    }
  }

  buildBody(req: GenerateRequest): Record<string, unknown> {
    const attachTo = lastUserIndex(req.messages)
    const messages: Record<string, unknown>[] = []
    if (req.system) messages.push({ role: 'system', content: req.system })
    req.messages.forEach((m, i) => {
      if (i !== attachTo || !req.attachments?.length) {
        messages.push({ role: m.role, content: m.content })
        return
      }
      const parts: Record<string, unknown>[] = req.attachments.map(a => {
        if (a.type === 'image') return { type: 'image_url', image_url: { url: `data:${a.mediaType};base64,${a.base64}` } }
        if (a.type === 'pdf') {
          return { type: 'file', file: { filename: a.filename ?? 'document.pdf', file_data: `data:application/pdf;base64,${a.base64}` } }
        }
        return { type: 'text', text: textAttachmentBody(a) }
      })
      parts.push({ type: 'text', text: m.content })
      messages.push({ role: m.role, content: parts })
    })

    const body: Record<string, unknown> = { model: req.model, messages, max_completion_tokens: req.maxOutputTokens }
    if (req.schema) {
      body.response_format = {
        type: 'json_schema',
        json_schema: { name: 'output', schema: req.schema, strict: this.options.strictSchema ?? false }
      }
    }
    if (req.effort && this.options.sendReasoningEffort !== false) body.reasoning_effort = req.effort
    return body
  }
}
