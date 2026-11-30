import type { GenerateRequest, GenerateResult, Provider } from '../types.js'
import { emptyUsage } from '../types.js'

export type MockStep =
  | Partial<GenerateResult>
  | Error
  | ((request: GenerateRequest) => Partial<GenerateResult> | Error | Promise<Partial<GenerateResult> | Error>)

/**
 * Scripted provider for tests and local development without API keys.
 * Each call consumes the next step; the last step repeats.
 */
export class MockProvider implements Provider {
  readonly calls: GenerateRequest[] = []
  private index = 0

  constructor(readonly name: string, private readonly steps: MockStep[] = [{ text: 'OK' }]) {}

  async generate(request: GenerateRequest): Promise<GenerateResult> {
    this.calls.push(request)
    const step = this.steps[Math.min(this.index++, this.steps.length - 1)]
    const outcome = typeof step === 'function' ? await step(request) : step
    if (outcome instanceof Error) throw outcome
    return {
      text: '',
      usage: emptyUsage(),
      stopReason: 'complete',
      model: request.model,
      latencyMs: 1,
      ...outcome
    }
  }
}
