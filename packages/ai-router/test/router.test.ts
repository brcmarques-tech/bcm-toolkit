import { describe, expect, it, vi } from 'vitest'

import {
  BudgetExceededError,
  ExhaustedError,
  InMemoryBudget,
  InMemoryCircuitBreaker,
  MemoryUsageSink,
  MockProvider,
  TransientError,
  createRouter,
  defineTask
} from '../src/index.js'
import { fakeClock, httpError, usage } from './helpers.js'

const chain = [
  { provider: 'a', model: 'a-1' },
  { provider: 'b', model: 'b-1' }
]
const task = defineTask<string>({ name: 'summarize', version: '1', chain })
const onlyA = defineTask<string>({ name: 'summarize', version: '1', chain: [chain[0]!] })
const input = { messages: [{ role: 'user' as const, content: 'hi' }], correlationId: 'c1' }
const pricing = { 'a:a-1': { input: 1, output: 2 }, 'b:b-1': { input: 1, output: 2 } }

describe('AiRouter', () => {
  it('returns the first provider answer and records priced usage', async () => {
    const sink = new MemoryUsageSink()
    const a = new MockProvider('a', [{ text: 'done', usage: usage(1_000_000, 500_000) }])
    const router = createRouter({ providers: [a], usage: sink, pricing, clock: fakeClock() })

    const res = await router.run(onlyA, input)

    expect(res.data).toBe('done')
    expect(res.fallbackFrom).toBeUndefined()
    expect(res.costUsd).toBeCloseTo(2)
    expect(sink.events).toHaveLength(1)
    expect(sink.events[0]).toMatchObject({ ok: true, task: 'summarize', taskVersion: '1', costUsd: 2, correlationId: 'c1' })
  })

  it('retries transient failures on the same model with exponential backoff', async () => {
    const clock = fakeClock()
    const a = new MockProvider('a', [httpError(503), httpError(429), { text: 'ok' }])
    const router = createRouter({ providers: [a], clock, defaults: { attemptsPerProvider: 3 } })

    const res = await router.run(task, input)

    expect(res.data).toBe('ok')
    expect(res.attempts).toBe(3)
    expect(clock.sleeps).toEqual([300, 600])
  })

  it('falls back to the next entry once retries are used up and reports where it came from', async () => {
    const onFallback = vi.fn()
    const a = new MockProvider('a', [httpError(500)])
    const b = new MockProvider('b', [{ text: 'from b' }])
    const router = createRouter({ providers: [a, b], clock: fakeClock(), hooks: { onFallback } })

    const res = await router.run(task, input)

    expect(res).toMatchObject({ data: 'from b', provider: 'b', fallbackFrom: 'a:a-1', attempts: 3 })
    expect(a.calls).toHaveLength(2)
    expect(onFallback).toHaveBeenCalledWith({ task: 'summarize', from: 'a:a-1', to: 'b:b-1', correlationId: 'c1' })
  })

  it('retries a rejected output once, then moves on', async () => {
    const strict = defineTask<number>({
      name: 'n',
      version: '1',
      chain,
      schema: { type: 'object' },
      parse: o => {
        const v = (o as { n?: unknown }).n
        if (typeof v !== 'number') throw new Error('n must be a number')
        return v
      }
    })
    const a = new MockProvider('a', [{ json: { n: 'x' } }])
    const b = new MockProvider('b', [{ json: { n: 7 } }])
    const router = createRouter({ providers: [a, b], clock: fakeClock(), defaults: { attemptsPerProvider: 5 } })

    const res = await router.run(strict, input)

    expect(res.data).toBe(7)
    expect(a.calls).toHaveLength(2)
  })

  it('does not repeat a truncated answer on the same model', async () => {
    const a = new MockProvider('a', [{ text: 'half', stopReason: 'truncated' }])
    const b = new MockProvider('b', [{ text: 'whole' }])
    const router = createRouter({ providers: [a, b], clock: fakeClock(), defaults: { attemptsPerProvider: 3 } })

    const res = await router.run(task, input)

    expect(res.data).toBe('whole')
    expect(a.calls).toHaveLength(1)
  })

  it.each([
    ['config (401)', httpError(401), 'open'],
    ['input rejected (413)', httpError(413), 'closed']
  ])('skips straight to the next entry on %s', async (_, err, circuit) => {
    const breaker = new InMemoryCircuitBreaker({ failureThreshold: 1 })
    const a = new MockProvider('a', [err])
    const b = new MockProvider('b', [{ text: 'b' }])
    const router = createRouter({ providers: [a, b], breaker, clock: fakeClock() })

    await router.run(task, input)

    expect(a.calls).toHaveLength(1)
    expect((await breaker.snapshot())['a:a-1']?.state).toBe(circuit)
  })

  it('treats a refusal as a reason to try the next provider, not as an outage', async () => {
    const breaker = new InMemoryCircuitBreaker({ failureThreshold: 1 })
    const a = new MockProvider('a', [{ stopReason: 'refused' }])
    const b = new MockProvider('b', [{ text: 'b' }])
    const router = createRouter({ providers: [a, b], breaker, clock: fakeClock() })

    const res = await router.run(task, input)

    expect(res.provider).toBe('b')
    expect((await breaker.snapshot())['a:a-1']?.state).toBe('closed')
  })

  it('opens the circuit after repeated failures and lets one trial through after the cooldown', async () => {
    const clock = fakeClock()
    const breaker = new InMemoryCircuitBreaker({ failureThreshold: 2, cooldownMs: 10_000, now: clock.now })
    const a = new MockProvider('a', [httpError(500), httpError(500), { text: 'a is back' }])
    const b = new MockProvider('b', [{ text: 'b' }])
    const router = createRouter({ providers: [a, b], breaker, clock })

    await router.run(task, input) // two failures -> open
    expect((await breaker.snapshot())['a:a-1']?.state).toBe('open')

    const skipped = await router.run(task, input)
    expect(skipped.provider).toBe('b')
    expect(a.calls).toHaveLength(2)

    clock.advance(10_001)
    const trial = await router.run(task, input)
    expect(trial).toMatchObject({ provider: 'a', data: 'a is back' })
    expect((await breaker.snapshot())['a:a-1']?.state).toBe('closed')
  })

  it('re-opens the circuit when the half-open trial fails, without retrying it', async () => {
    const clock = fakeClock()
    const breaker = new InMemoryCircuitBreaker({ failureThreshold: 1, cooldownMs: 1000, now: clock.now })
    const a = new MockProvider('a', [httpError(500)])
    const b = new MockProvider('b', [{ text: 'b' }])
    const router = createRouter({ providers: [a, b], breaker, clock, defaults: { attemptsPerProvider: 3 } })

    await router.run(task, input)
    expect(a.calls).toHaveLength(1)
    clock.advance(1001)
    await router.run(task, input)
    expect(a.calls).toHaveLength(2)
    expect((await breaker.snapshot())['a:a-1']?.state).toBe('open')
  })

  it('hands back the half-open trial when the budget stops the call', async () => {
    const clock = fakeClock()
    const breaker = new InMemoryCircuitBreaker({ failureThreshold: 1, cooldownMs: 1000, now: clock.now })
    const a = new MockProvider('a', [httpError(500), { text: 'ok' }])
    let blocked = false
    const budget = {
      async reserve() {
        if (blocked) throw new BudgetExceededError('over', 'tenant:x')
        return { async commit() {}, async release() {} }
      }
    }
    const router = createRouter({ providers: [a], breaker, budget, clock })

    await expect(router.run(onlyA, input)).rejects.toBeInstanceOf(ExhaustedError)
    clock.advance(1001)
    blocked = true
    await expect(router.run(onlyA, input)).rejects.toBeInstanceOf(BudgetExceededError)
    blocked = false
    const res = await router.run(onlyA, input) // the trial slot must still be available
    expect(res.data).toBe('ok')
  })

  it('reserves spend before calling so concurrent requests cannot overshoot a tenant limit', async () => {
    const budget = new InMemoryBudget({ perTenantUsd: 1 })
    let open!: () => void
    const gate = new Promise<void>(r => (open = r))
    const a = new MockProvider('a', [
      async () => {
        await gate
        return { text: 'ok', usage: usage(0, 400_000) }
      }
    ])
    const router = createRouter({
      providers: [a],
      budget,
      pricing: { 'a:a-1': { input: 0, output: 1 } },
      clock: fakeClock(),
      defaults: { maxOutputTokens: 400_000 }
    })
    const run = () => router.run(onlyA, { ...input, tenantId: 'x' })

    const all = Promise.allSettled([run(), run(), run()])
    await new Promise(r => setTimeout(r, 0))
    open()
    const settled = await all

    expect(settled.filter(s => s.status === 'fulfilled')).toHaveLength(2)
    const rejected = settled.find(s => s.status === 'rejected') as PromiseRejectedResult
    expect(rejected.reason).toBeInstanceOf(BudgetExceededError)
    expect(budget.usage('x').spentUsd).toBeCloseTo(0.8)
    expect(budget.usage('x').heldUsd).toBeCloseTo(0)
  })

  it('bills the tokens of rejected responses', async () => {
    const sink = new MemoryUsageSink()
    const a = new MockProvider('a', [{ text: 'cut', stopReason: 'truncated', usage: usage(1_000_000, 0) }])
    const b = new MockProvider('b', [{ text: 'b' }])
    const router = createRouter({ providers: [a, b], usage: sink, pricing, clock: fakeClock() })

    await router.run(task, input)

    expect(sink.events[0]).toMatchObject({ ok: false, errorKind: 'invalid_output', costUsd: 1 })
    expect(sink.events[1]).toMatchObject({ ok: true, fallbackFrom: 'a:a-1' })
  })

  it('throws ExhaustedError listing every failure', async () => {
    const onExhausted = vi.fn()
    const a = new MockProvider('a', [httpError(401)])
    const router = createRouter({ providers: [a], clock: fakeClock(), hooks: { onExhausted } })

    const err = await router.run(task, input).catch(e => e)

    expect(err).toBeInstanceOf(ExhaustedError)
    // a: real 401; b: not registered
    expect(err.failures.map((f: { kind: string }) => f.kind)).toEqual(['config', 'config'])
    expect(onExhausted).toHaveBeenCalledOnce()
  })

  it('skips providers switched off at runtime', async () => {
    const a = new MockProvider('a')
    const b = new MockProvider('b', [{ text: 'b' }])
    const router = createRouter({ providers: [a, b], clock: fakeClock(), isProviderEnabled: p => p !== 'a' })

    const res = await router.run(task, input)

    expect(a.calls).toHaveLength(0)
    expect(res.fallbackFrom).toBe('a:a-1')
  })

  it('aborts a hung call at the per-attempt timeout and treats it as transient', async () => {
    let aborted = false
    const a = new MockProvider('a', [
      req => new Promise(() => req.signal?.addEventListener('abort', () => (aborted = true)))
    ])
    const b = new MockProvider('b', [{ text: 'b' }])
    const onAttemptFailed = vi.fn()
    const router = createRouter({
      providers: [a, b],
      clock: fakeClock(),
      defaults: { timeoutMs: 20, attemptsPerProvider: 1 },
      hooks: { onAttemptFailed }
    })

    const res = await router.run(task, input)

    expect(res.provider).toBe('b')
    expect(aborted).toBe(true)
    expect(onAttemptFailed.mock.calls[0]![1]).toBeInstanceOf(TransientError)
  })

  it('never re-calls the provider when our own ports fail after a good answer', async () => {
    const a = new MockProvider('a', [{ text: 'ok' }])
    const b = new MockProvider('b', [{ text: 'b' }])
    let commits = 0
    const budget = {
      async reserve() {
        return {
          async commit() {
            if (commits++ === 0) throw new Error('billing table locked')
          },
          async release() {}
        }
      }
    }
    const router = createRouter({ providers: [a, b], budget, clock: fakeClock() })

    await expect(router.run(task, input)).rejects.toThrow('billing table locked')
    expect(a.calls).toHaveLength(1)
    expect(b.calls).toHaveLength(0)
  })

  it('ignores errors thrown by observability hooks', async () => {
    const a = new MockProvider('a', [httpError(401)])
    const b = new MockProvider('b', [{ text: 'b' }])
    const boom = () => {
      throw new Error('logger down')
    }
    const router = createRouter({
      providers: [a, b],
      clock: fakeClock(),
      hooks: { onAttemptFailed: boom, onFallback: boom }
    })

    await expect(router.run(task, input)).resolves.toMatchObject({ data: 'b' })
    expect(b.calls).toHaveLength(1)
  })

  it('keeps working when the usage sink throws', async () => {
    const onUsageSinkError = vi.fn()
    const router = createRouter({
      providers: [new MockProvider('a', [{ text: 'ok' }])],
      clock: fakeClock(),
      usage: {
        record: () => {
          throw new Error('db down')
        }
      },
      hooks: { onUsageSinkError }
    })

    await expect(router.run(task, input)).resolves.toMatchObject({ data: 'ok' })
    expect(onUsageSinkError).toHaveBeenCalledOnce()
  })

  it('probe reports health and closes an open circuit on success', async () => {
    const clock = fakeClock()
    const breaker = new InMemoryCircuitBreaker({ failureThreshold: 1, now: clock.now })
    await breaker.onFailure('a:a-1')
    const router = createRouter({ providers: [new MockProvider('a')], breaker, clock })

    const res = await router.probe('a', 'a-1')

    expect(res.ok).toBe(true)
    expect((await breaker.snapshot())['a:a-1']?.state).toBe('closed')
  })
})
