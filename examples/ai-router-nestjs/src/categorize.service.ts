import { Injectable, ServiceUnavailableException } from '@nestjs/common'
import { z } from 'zod'

import { AiRouter, ExhaustedError, defineTask, untrustedInputRules, wrapUntrusted } from '@bcm/ai-router'

const Result = z.object({
  items: z.array(z.object({ description: z.string(), category: z.string() }))
})

const categorizeExpenses = defineTask({
  name: 'categorize-expenses',
  version: '1',
  chain: [
    { provider: 'gemini', model: 'gemini-2.5-flash' },
    { provider: 'anthropic', model: 'claude-opus-5-5' }
  ],
  system: [
    'Assign each expense line to exactly one of the categories provided. Use "other" when none fits.',
    untrustedInputRules()
  ].join('\n\n'),
  schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: { description: { type: 'string' }, category: { type: 'string' } },
          required: ['description', 'category']
        }
      }
    },
    required: ['items']
  },
  parse: o => Result.parse(o)
})

@Injectable()
export class CategorizeService {
  constructor(private readonly ai: AiRouter) {}

  async categorize(lines: string[], categories: string[], tenantId: string) {
    try {
      const { data } = await this.ai.run(categorizeExpenses, {
        tenantId,
        messages: [
          {
            role: 'user',
            content: `Categories: ${categories.join(', ')}\n\n${wrapUntrusted(lines.join('\n'))}`
          }
        ]
      })
      return data.items
    } catch (err) {
      if (err instanceof ExhaustedError) throw new ServiceUnavailableException('AI is unavailable, try again shortly.')
      throw err
    }
  }
}
