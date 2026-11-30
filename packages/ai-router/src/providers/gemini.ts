import { classifyProviderError } from '../errors.js'
import type { GenerateRequest, GenerateResult, Provider, StopReason, TokenUsage } from '../types.js'
import { lastUserIndex, parseJsonOutput, textAttachmentBody } from './shared.js'

/** The subset of `@google/genai` this adapter uses. Pass `new GoogleGenAI({ apiKey })`. */
export interface GeminiClientLike {
  models: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK has its own params type
    generateContent(params: any): Promise<unknown>
  }
}

interface GeminiResponse {
  text?: string
  modelVersion?: string
  candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>
  promptFeedback?: { blockReason?: string }
  usageMetadata?: {
    promptTokenCount?: number
    cachedContentTokenCount?: number
    candidatesTokenCount?: number
    thoughtsTokenCount?: number
  }
}

const REFUSAL_REASONS = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION'])

export interface GeminiProviderOptions {
  client: GeminiClientLike
  name?: string
  /**
   * Extra `config` fields merged into every request (e.g. thinking settings).
   * Effort is not mapped automatically because Gemini's thinking controls
   * differ between model generations.
   */
  extraConfig?: (req: GenerateRequest) => Record<string, unknown> | undefined
}

export class GeminiProvider implements Provider {
  readonly name: string

  constructor(private readonly options: GeminiProviderOptions) {
    this.name = options.name ?? 'gemini'
  }

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    const started = Date.now()
    let response: GeminiResponse
    try {
      response = (await this.options.client.models.generateContent(this.buildParams(req))) as GeminiResponse
    } catch (err) {
      throw classifyProviderError(err, this.name)
    }

    const meta = response.usageMetadata ?? {}
    const usage: TokenUsage = {
      inputTokens: meta.promptTokenCount ?? 0,
      cachedInputTokens: meta.cachedContentTokenCount ?? 0,
      cacheWriteTokens: 0,
      outputTokens: (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0)
    }
    const candidate = response.candidates?.[0]
    const text =
      response.text ??
      (candidate?.content?.parts ?? []).filter(p => !p.thought).map(p => p.text ?? '').join('')
    const finish = candidate?.finishReason
    const stopReason: StopReason =
      response.promptFeedback?.blockReason || (finish && REFUSAL_REASONS.has(finish))
        ? 'refused'
        : finish === 'MAX_TOKENS'
          ? 'truncated'
          : 'complete'

    return {
      text,
      json: req.schema && stopReason === 'complete' ? parseJsonOutput(text, this.name, usage) : undefined,
      usage,
      stopReason,
      model: response.modelVersion ?? req.model,
      latencyMs: Date.now() - started
    }
  }

  buildParams(req: GenerateRequest): Record<string, unknown> {
    const attachTo = lastUserIndex(req.messages)
    const contents = req.messages.map((m, i) => {
      const parts: Record<string, unknown>[] = []
      if (i === attachTo) {
        for (const a of req.attachments ?? []) {
          if (a.type === 'image') parts.push({ inlineData: { mimeType: a.mediaType, data: a.base64 } })
          else if (a.type === 'pdf') parts.push({ inlineData: { mimeType: 'application/pdf', data: a.base64 } })
          else parts.push({ text: textAttachmentBody(a) })
        }
      }
      parts.push({ text: m.content })
      return { role: m.role === 'assistant' ? 'model' : 'user', parts }
    })

    const config: Record<string, unknown> = {
      maxOutputTokens: req.maxOutputTokens,
      abortSignal: req.signal,
      httpOptions: { timeout: req.timeoutMs }
    }
    if (req.system) config.systemInstruction = req.system
    if (req.schema) {
      config.responseMimeType = 'application/json'
      config.responseJsonSchema = req.schema
    }
    Object.assign(config, this.options.extraConfig?.(req) ?? {})
    return { model: req.model, contents, config }
  }
}
