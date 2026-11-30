import type { RouterClock } from '../src/index.js'

export function fakeClock(start = 1_700_000_000_000): RouterClock & { sleeps: number[]; advance(ms: number): void } {
  let t = start
  const sleeps: number[] = []
  return {
    sleeps,
    now: () => t,
    random: () => 0,
    async sleep(ms) {
      sleeps.push(ms)
      t += ms
    },
    advance(ms) {
      t += ms
    }
  }
}

export const usage = (input: number, output: number) => ({
  inputTokens: input,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: output
})

export const httpError = (status: number, message = 'boom') => Object.assign(new Error(message), { status })
