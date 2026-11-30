import Anthropic from '@anthropic-ai/sdk'
import { GoogleGenAI } from '@google/genai'
import { Global, Logger, Module } from '@nestjs/common'
import OpenAI from 'openai'

import {
  AiRouter,
  AnthropicProvider,
  GeminiProvider,
  OpenAIProvider,
  createRouter,
  type Provider,
  type UsageSink
} from '@bcm/ai-router'

/**
 * Wiring only: the router itself knows nothing about Nest. Swap the usage
 * sink for a repository (TypeORM, Prisma…) to persist every attempt.
 */
@Global()
@Module({
  providers: [
    {
      provide: AiRouter,
      useFactory: (): AiRouter => {
        const logger = new Logger('AI')
        const providers: Provider[] = []
        if (process.env.ANTHROPIC_API_KEY) providers.push(new AnthropicProvider({ client: new Anthropic() }))
        if (process.env.OPENAI_API_KEY) providers.push(new OpenAIProvider({ client: new OpenAI() }))
        if (process.env.GEMINI_API_KEY) {
          providers.push(new GeminiProvider({ client: new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) }))
        }
        const usage: UsageSink = {
          record: e =>
            logger.log(`${e.task} ${e.provider}:${e.model} ok=${e.ok} usd=${e.costUsd.toFixed(5)} ${e.latencyMs}ms`)
        }
        return createRouter({
          providers,
          usage,
          hooks: { onFallback: f => logger.warn(`${f.task}: ${f.from} -> ${f.to}`) }
        })
      }
    }
  ],
  exports: [AiRouter]
})
export class AiModule {}
