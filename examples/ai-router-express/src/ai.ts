import Anthropic from '@anthropic-ai/sdk'
import { GoogleGenAI } from '@google/genai'
import OpenAI from 'openai'
import { z } from 'zod'

import {
  AnthropicProvider,
  GeminiProvider,
  InMemoryBudget,
  MemoryUsageSink,
  OpenAIProvider,
  createRouter,
  defineTask,
  untrustedInputRules,
  type Provider
} from '@bcm/ai-router'

// Register only the providers that have a key, so the app boots with any subset.
const providers: Provider[] = []
if (process.env.ANTHROPIC_API_KEY) providers.push(new AnthropicProvider({ client: new Anthropic() }))
if (process.env.OPENAI_API_KEY) providers.push(new OpenAIProvider({ client: new OpenAI() }))
if (process.env.GEMINI_API_KEY) {
  providers.push(new GeminiProvider({ client: new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) }))
}

export const usageLog = new MemoryUsageSink()
export const budget = new InMemoryBudget({ perTenantUsd: 5, globalUsd: 100 })

export const router = createRouter({
  providers,
  usage: usageLog,
  budget,
  // USD per million tokens. Illustrative values: model ids and prices change, keep them in config.
  pricing: {
    'anthropic:claude-opus-5-5': { input: 4, output: 20, cachedInput: 0.2, cacheWrite: 5 },
    'openai:gpt-5.1': { input: 1.25, output: 10, cachedInput: 0.125 },
    'gemini:gemini-2.5-flash': { input: 0.3, output: 2.5, cachedInput: 0.03 }
  },
  defaults: { timeoutMs: 45_000, attemptsPerProvider: 2 },
  hooks: {
    onFallback: ({ task, from, to }) => console.warn(`[ai] ${task}: ${from} -> ${to}`),
    onExhausted: (err, { task }) => console.error(`[ai] ${task} failed`, err.failures)
  }
})

const TicketSummary = z.object({
  summary: z.string().min(1),
  sentiment: z.enum(['positive', 'neutral', 'negative']),
  urgent: z.boolean()
})
export type TicketSummary = z.infer<typeof TicketSummary>

export const summarizeTicket = defineTask<TicketSummary>({
  name: 'summarize-ticket',
  version: '2026-11-30',
  chain: [
    { provider: 'anthropic', model: 'claude-opus-5-5' },
    { provider: 'openai', model: 'gpt-5.1' },
    { provider: 'gemini', model: 'gemini-2.5-flash' }
  ],
  system: [
    'You triage customer support tickets. Summarise the ticket in one sentence, classify its sentiment, and flag it urgent only if the customer is blocked from using the product.',
    untrustedInputRules()
  ].join('\n\n'),
  schema: {
    type: 'object',
    properties: {
      summary: { type: 'string' },
      sentiment: { type: 'string', enum: ['positive', 'neutral', 'negative'] },
      urgent: { type: 'boolean' }
    },
    required: ['summary', 'sentiment', 'urgent'],
    additionalProperties: false
  },
  parse: output => TicketSummary.parse(output),
  maxOutputTokens: 8000,
  effort: 'low'
})
