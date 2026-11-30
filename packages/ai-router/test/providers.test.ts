import { describe, expect, it } from 'vitest'

import {
  AnthropicProvider,
  ConfigError,
  GeminiProvider,
  InputRejectedError,
  InvalidOutputError,
  OpenAIProvider,
  TransientError,
  type GenerateRequest
} from '../src/index.js'
import { httpError } from './helpers.js'

const base: GenerateRequest = {
  model: 'm',
  system: 'Be brief.',
  messages: [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'reply' },
    { role: 'user', content: 'Read these.' }
  ],
  attachments: [
    { type: 'text', text: 'a,b', label: 'sheet.csv' },
    { type: 'image', mediaType: 'image/png', base64: 'AAA' },
    { type: 'pdf', base64: 'PDF', filename: 'x.pdf' }
  ],
  schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
  maxOutputTokens: 1000,
  timeoutMs: 5000,
  effort: 'low'
}

/** Records the request and returns (or throws) a canned response. */
function recorder<T>(respond: () => T) {
  const calls: unknown[][] = []
  const fn = async (...args: unknown[]) => {
    calls.push(args)
    return respond()
  }
  return { calls, fn }
}

describe('AnthropicProvider', () => {
  const reply = {
    model: 'm-2026',
    stop_reason: 'end_turn',
    content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"ok":true}' }],
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 900, cache_creation_input_tokens: 50 }
  }

  it('builds a Messages API request and normalises usage', async () => {
    const create = recorder(() => reply)
    const p = new AnthropicProvider({ client: { messages: { create: create.fn } } })

    const res = await p.generate(base)

    const [body, opts] = create.calls[0] as [Record<string, any>, Record<string, any>]
    expect(body.model).toBe('m')
    expect(body.max_tokens).toBe(1000)
    expect(body.system).toEqual([{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }])
    expect(body.output_config).toEqual({ format: { type: 'json_schema', schema: base.schema }, effort: 'low' })
    expect(body.messages[0]).toEqual({ role: 'user', content: 'first' })
    expect(body.messages[2].content.map((b: any) => b.type)).toEqual(['text', 'image', 'document', 'text'])
    expect(body.messages[2].content[0].text).toBe('sheet.csv:\na,b')
    expect(opts).toMatchObject({ maxRetries: 0, timeout: 5000 })

    expect(res).toMatchObject({ json: { ok: true }, stopReason: 'complete', model: 'm-2026' })
    expect(res.usage).toEqual({ inputTokens: 1050, cachedInputTokens: 900, cacheWriteTokens: 50, outputTokens: 20 })
  })

  it.each([
    ['max_tokens', 'truncated'],
    ['refusal', 'refused']
  ])('maps stop_reason %s to %s', async (stop, expected) => {
    const p = new AnthropicProvider({ client: { messages: { create: async () => ({ ...reply, stop_reason: stop }) } } })
    expect((await p.generate(base)).stopReason).toBe(expected)
  })

  it('reports invalid JSON with the billed usage attached', async () => {
    const bad = { ...reply, content: [{ type: 'text', text: 'not json' }] }
    const p = new AnthropicProvider({ client: { messages: { create: async () => bad } } })
    const err = await p.generate(base).catch(e => e)
    expect(err).toBeInstanceOf(InvalidOutputError)
    expect(err.usage.outputTokens).toBe(20)
  })
})

describe('OpenAIProvider', () => {
  const reply = {
    model: 'gpt-x',
    choices: [{ finish_reason: 'stop', message: { content: '```json\n{"ok":true}\n```', refusal: null } }],
    usage: { prompt_tokens: 1000, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 800 } }
  }

  it('builds a Chat Completions request and normalises usage', async () => {
    const create = recorder(() => reply)
    const p = new OpenAIProvider({ client: { chat: { completions: { create: create.fn } } } })

    const res = await p.generate(base)

    const [body] = create.calls[0] as [Record<string, any>]
    expect(body.messages[0]).toEqual({ role: 'system', content: 'Be brief.' })
    expect(body.messages[3].content.map((c: any) => c.type)).toEqual(['text', 'image_url', 'file', 'text'])
    expect(body.messages[3].content[1].image_url.url).toBe('data:image/png;base64,AAA')
    expect(body.max_completion_tokens).toBe(1000)
    expect(body.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'output', schema: base.schema, strict: false } })
    expect(body.reasoning_effort).toBe('low')

    expect(res.json).toEqual({ ok: true })
    expect(res.usage).toEqual({ inputTokens: 1000, cachedInputTokens: 800, cacheWriteTokens: 0, outputTokens: 30 })
  })

  it('detects truncation and refusals', async () => {
    const trunc = new OpenAIProvider({ client: { chat: { completions: { create: async () => ({ ...reply, choices: [{ finish_reason: 'length', message: { content: '{' } }] }) } } } })
    const refuse = new OpenAIProvider({ client: { chat: { completions: { create: async () => ({ ...reply, choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'no' } }] }) } } } })
    expect((await trunc.generate(base)).stopReason).toBe('truncated')
    expect((await refuse.generate(base)).stopReason).toBe('refused')
  })
})

describe('GeminiProvider', () => {
  const reply = {
    text: '{"ok":true}',
    modelVersion: 'gemini-x-001',
    candidates: [{ finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 500, cachedContentTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 40 }
  }

  it('builds a generateContent request and counts thinking tokens as output', async () => {
    const gen = recorder(() => reply)
    const p = new GeminiProvider({ client: { models: { generateContent: gen.fn } }, extraConfig: () => ({ temperature: 0 }) })

    const res = await p.generate(base)

    const [params] = gen.calls[0] as [Record<string, any>]
    expect(params.contents.map((c: any) => c.role)).toEqual(['user', 'model', 'user'])
    expect(params.contents[2].parts).toHaveLength(4)
    expect(params.contents[2].parts[2]).toEqual({ inlineData: { mimeType: 'application/pdf', data: 'PDF' } })
    expect(params.config).toMatchObject({
      systemInstruction: 'Be brief.',
      maxOutputTokens: 1000,
      responseMimeType: 'application/json',
      responseJsonSchema: base.schema,
      temperature: 0
    })

    expect(res).toMatchObject({ json: { ok: true }, model: 'gemini-x-001' })
    expect(res.usage).toEqual({ inputTokens: 500, cachedInputTokens: 100, cacheWriteTokens: 0, outputTokens: 50 })
  })

  it('treats a blocked prompt as a refusal', async () => {
    const p = new GeminiProvider({ client: { models: { generateContent: async () => ({ text: '', promptFeedback: { blockReason: 'SAFETY' } }) } } })
    expect((await p.generate(base)).stopReason).toBe('refused')
  })
})

describe('error classification (shared by all adapters)', () => {
  it.each([
    [429, TransientError],
    [503, TransientError],
    [401, ConfigError],
    [404, ConfigError],
    [400, InputRejectedError],
    [413, InputRejectedError]
  ])('HTTP %i becomes %s', async (status, Type) => {
    const p = new AnthropicProvider({
      client: {
        messages: {
          create: async () => {
            throw httpError(status)
          }
        }
      }
    })
    await expect(p.generate(base)).rejects.toBeInstanceOf(Type)
  })

  it('network errors without a status are transient', async () => {
    const p = new OpenAIProvider({
      client: {
        chat: {
          completions: {
            create: async () => {
              throw new Error('ECONNRESET')
            }
          }
        }
      }
    })
    await expect(p.generate(base)).rejects.toBeInstanceOf(TransientError)
  })
})
