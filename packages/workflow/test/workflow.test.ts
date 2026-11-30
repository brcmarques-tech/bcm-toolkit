import { describe, expect, it, vi } from 'vitest'

import {
  defineWorkflow,
  ForbiddenTransitionError,
  GuardRejectedError,
  InMemoryInstanceStore,
  InvalidTransitionError,
  toMermaid,
  VersionConflictError,
  WorkflowDefinitionError,
  WorkflowEngine
} from '../src/index.js'

type S = 'awaiting_payment' | 'pending' | 'accepted' | 'delivered' | 'cancelled' | 'expired'
type E = 'pay' | 'accept' | 'deliver' | 'cancel' | 'expire' | 'auto_cancel'
const MIN = 60_000

function orderFlow(notify = vi.fn()) {
  return defineWorkflow<S, E, { totalCents: number }>({
    name: 'order',
    initial: 'awaiting_payment',
    states: {
      awaiting_payment: { on: { pay: 'pending', expire: 'expired' }, timeout: { afterMs: 30 * MIN, event: 'expire' } },
      pending: {
        on: { accept: { to: 'accepted', roles: ['store'] }, cancel: 'cancelled', auto_cancel: 'cancelled' },
        timeout: { afterMs: 10 * MIN, event: 'auto_cancel' },
        onEnter: ctx => notify('store', ctx.instance.id)
      },
      accepted: {
        on: {
          deliver: { to: 'delivered', guard: ctx => (ctx.payload as { code?: string })?.code === '1234' || 'wrong delivery code' },
          cancel: 'cancelled'
        }
      },
      delivered: { final: true },
      cancelled: { final: true, onEnter: ctx => notify('customer', ctx.instance.id, ctx.event) },
      expired: { final: true }
    }
  })
}

function setup() {
  const clock = { now: new Date('2026-12-01T12:00:00Z') }
  const notify = vi.fn()
  const store = new InMemoryInstanceStore()
  const engine = new WorkflowEngine(orderFlow(notify), store, { now: () => clock.now })
  const advance = (min: number) => (clock.now = new Date(clock.now.getTime() + min * MIN))
  return { engine, store, notify, advance }
}

describe('WorkflowEngine', () => {
  it('moves through valid transitions, records history and runs effects after saving', async () => {
    const { engine, notify } = setup()
    await engine.start('o1', { totalCents: 5000 }, 'customer:1')
    await engine.send('o1', 'pay')
    await engine.send('o1', 'accept', { actor: 'store:9', roles: ['store'] })
    const done = await engine.send('o1', 'deliver', { payload: { code: '1234' } })

    expect(done).toMatchObject({ state: 'delivered', version: 4, deadline: undefined })
    expect(done.history.map(h => `${h.from ?? '∅'}→${h.to}`)).toEqual(['∅→awaiting_payment', 'awaiting_payment→pending', 'pending→accepted', 'accepted→delivered'])
    expect(notify).toHaveBeenCalledWith('store', 'o1')
  })

  it('refuses invalid events, wrong roles and failing guards with clear errors', async () => {
    const { engine } = setup()
    await engine.start('o1', { totalCents: 1 })
    await expect(engine.send('o1', 'accept')).rejects.toThrow(new InvalidTransitionError('awaiting_payment', 'accept', ['pay', 'expire']))
    await engine.send('o1', 'pay')
    await expect(engine.send('o1', 'accept', { roles: ['customer'] })).rejects.toBeInstanceOf(ForbiddenTransitionError)
    await engine.send('o1', 'accept', { roles: ['store'] })
    await expect(engine.send('o1', 'deliver', { payload: { code: '0000' } })).rejects.toThrow(new GuardRejectedError('deliver', 'wrong delivery code'))
    expect(await engine.available('o1')).toEqual(['deliver', 'cancel'])
  })

  it('fires deadlines on their own', async () => {
    const { engine, store, advance, notify } = setup()
    await engine.start('o1', { totalCents: 1 })
    await engine.send('o1', 'pay')
    advance(9)
    expect((await engine.processDue()).fired).toEqual([])
    advance(1)
    expect((await engine.processDue()).fired).toEqual([{ id: 'o1', event: 'auto_cancel', to: 'cancelled' }])
    expect((await store.get('o1'))?.history.at(-1)).toMatchObject({ actor: 'system:timeout' })
    expect(notify).toHaveBeenCalledWith('customer', 'o1', 'auto_cancel')
  })

  it('a person acting before the deadline wins; the stale deadline is skipped', async () => {
    const { engine, store, advance } = setup()
    await engine.start('o1', { totalCents: 1 })
    await engine.send('o1', 'pay')
    advance(11)
    const due = await store.due(new Date('2027-01-01'), 10) // a worker read the due list…
    await engine.send('o1', 'accept', { roles: ['store'] }) // …then the store accepted
    // simulate that worker firing with what it read
    await expect(engine.send('o1', 'auto_cancel', { expectedVersion: due[0]!.version })).rejects.toBeInstanceOf(VersionConflictError)
    expect((await engine.processDue()).fired).toEqual([])
    expect((await store.get('o1'))?.state).toBe('accepted')
  })

  it('lets two workers process deadlines concurrently without firing twice', async () => {
    const { engine, advance, notify } = setup()
    for (const id of ['a', 'b', 'c']) {
      await engine.start(id, { totalCents: 1 })
      await engine.send(id, 'pay')
    }
    advance(10)
    const [w1, w2] = await Promise.all([engine.processDue(), engine.processDue()])
    expect(w1.fired.length + w2.fired.length).toBe(3)
    expect(notify.mock.calls.filter(c => c[0] === 'customer')).toHaveLength(3)
  })

  it('reports effect failures without undoing a transition that already happened', async () => {
    const onEffectError = vi.fn()
    const def = defineWorkflow<'a' | 'b', 'go', unknown>({
      name: 'x',
      initial: 'a',
      states: { a: { on: { go: 'b' } }, b: { final: true, onEnter: () => { throw new Error('email down') } } }
    })
    const store = new InMemoryInstanceStore()
    const engine = new WorkflowEngine(def, store, { onEffectError })
    await engine.start('1', null)
    await expect(engine.send('1', 'go')).resolves.toMatchObject({ state: 'b' })
    expect(onEffectError).toHaveBeenCalledOnce()
    expect((await store.get('1'))?.state).toBe('b')
  })
})

describe('definitions', () => {
  it('rejects broken definitions with every problem listed', () => {
    const err = (() => {
      try {
        defineWorkflow<'a' | 'b' | 'c' | 'z', 'go' | 'tick', unknown>({
          name: 'bad',
          initial: 'a',
          states: {
            a: { on: { go: 'b' }, timeout: { afterMs: 1000, event: 'tick' } },
            b: { on: {} },
            c: { final: true, on: { go: 'a' } },
            z: { final: true }
          }
        })
      } catch (e) {
        return e as WorkflowDefinitionError
      }
    })()
    expect(err).toBeInstanceOf(WorkflowDefinitionError)
    expect(err!.problems).toEqual([
      '"a" timeout fires "tick", which the state does not handle',
      'state "b" has no way out; mark it final',
      'final state "c" must not have transitions or a timeout',
      'state "c" is unreachable',
      'state "z" is unreachable'
    ])
  })

  it('renders a Mermaid diagram with automatic transitions labelled', () => {
    const mermaid = toMermaid(orderFlow())
    expect(mermaid).toContain('[*] --> awaiting_payment')
    expect(mermaid).toContain('pending --> cancelled: auto_cancel (after 10min)')
    expect(mermaid).toContain('delivered --> [*]')
  })
})
