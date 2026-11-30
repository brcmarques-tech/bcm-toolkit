import { normalizeTransition, type Instance, type TransitionContext, type WorkflowDefinition } from './definition.js'

export class InvalidTransitionError extends Error {
  constructor(readonly state: string, readonly event: string, readonly allowed: string[]) {
    super(`cannot "${event}" while "${state}"${allowed.length ? ` (allowed: ${allowed.join(', ')})` : ' (final state)'}`)
    this.name = 'InvalidTransitionError'
  }
}

export class GuardRejectedError extends Error {
  constructor(readonly event: string, readonly reason: string) {
    super(reason)
    this.name = 'GuardRejectedError'
  }
}

export class ForbiddenTransitionError extends Error {
  constructor(readonly event: string, readonly roles: string[]) {
    super(`"${event}" requires one of the roles: ${roles.join(', ')}`)
    this.name = 'ForbiddenTransitionError'
  }
}

export class VersionConflictError extends Error {
  constructor(readonly id: string) {
    super(`instance ${id} changed since it was read`)
    this.name = 'VersionConflictError'
  }
}

/**
 * Persistence. `save` must be conditional on the previous version
 * (`UPDATE … WHERE id = ? AND version = ?`) and throw VersionConflictError
 * otherwise: that is what lets several workers process deadlines safely.
 */
export interface InstanceStore {
  insert(instance: Instance<string, unknown>): Promise<void>
  get(id: string): Promise<Instance<string, unknown> | undefined>
  save(instance: Instance<string, unknown>, expectedVersion: number): Promise<void>
  /** Instances whose deadline is at or before `now`, oldest first. Index the deadline column. */
  due(now: Date, limit: number): Promise<Array<Instance<string, unknown>>>
}

export class InMemoryInstanceStore implements InstanceStore {
  private items = new Map<string, Instance<string, unknown>>()
  async insert(i: Instance<string, unknown>) {
    if (this.items.has(i.id)) throw new Error(`instance ${i.id} already exists`)
    this.items.set(i.id, structuredClone(i))
  }
  async get(id: string) {
    const i = this.items.get(id)
    return i && structuredClone(i)
  }
  async save(i: Instance<string, unknown>, expectedVersion: number) {
    const current = this.items.get(i.id)
    if (!current || current.version !== expectedVersion) throw new VersionConflictError(i.id)
    this.items.set(i.id, structuredClone(i))
  }
  async due(now: Date, limit: number) {
    return [...this.items.values()]
      .filter(i => i.deadline && i.deadline.at <= now)
      .sort((a, b) => a.deadline!.at.getTime() - b.deadline!.at.getTime())
      .slice(0, limit)
      .map(i => structuredClone(i))
  }
}

export interface SendOptions {
  actor?: string
  /** Roles of the actor, checked against the transition's `roles`. */
  roles?: string[]
  payload?: unknown
  /** Fail with VersionConflictError if the instance changed since this version was read. */
  expectedVersion?: number
}

export class WorkflowEngine<S extends string, E extends string, D = unknown> {
  private readonly now: () => Date

  constructor(
    private readonly definition: WorkflowDefinition<S, E, D>,
    private readonly store: InstanceStore,
    options: { now?: () => Date; onEffectError?: (err: unknown, ctx: TransitionContext<S, E, D>) => void } = {}
  ) {
    this.now = options.now ?? (() => new Date())
    this.onEffectError = options.onEffectError
  }

  private readonly onEffectError?: (err: unknown, ctx: TransitionContext<S, E, D>) => void

  async start(id: string, data: D, actor?: string): Promise<Instance<S, D>> {
    const now = this.now()
    const instance: Instance<S, D> = {
      id,
      workflow: this.definition.name,
      state: this.definition.initial,
      data,
      version: 1,
      enteredAt: now,
      deadline: this.deadlineFor(this.definition.initial, now),
      history: [{ from: null, to: this.definition.initial, event: 'start', at: now, actor }]
    }
    await this.store.insert(instance as Instance<string, unknown>)
    await this.runEnter({ instance, event: 'start' as E, from: instance.state, to: instance.state, actor })
    return instance
  }

  /** Events the instance accepts right now (for enabling buttons in the UI). */
  async available(id: string): Promise<E[]> {
    const instance = await this.load(id)
    return Object.keys(this.definition.states[instance.state].on ?? {}) as E[]
  }

  async send(id: string, event: E, options: SendOptions = {}): Promise<Instance<S, D>> {
    const instance = await this.load(id)
    if (options.expectedVersion !== undefined && options.expectedVersion !== instance.version) throw new VersionConflictError(id)
    const state = this.definition.states[instance.state]
    const raw = state.on?.[event]
    if (!raw) throw new InvalidTransitionError(instance.state, event, Object.keys(state.on ?? {}))
    const spec = normalizeTransition(raw)
    if (spec.roles?.length && !spec.roles.some(r => options.roles?.includes(r))) throw new ForbiddenTransitionError(event, spec.roles)

    const ctx: TransitionContext<S, E, D> = { instance, event, from: instance.state, to: spec.to, actor: options.actor, payload: options.payload }
    if (spec.guard) {
      const verdict = await spec.guard(ctx)
      if (verdict !== true) throw new GuardRejectedError(event, typeof verdict === 'string' ? verdict : `"${event}" is not allowed now`)
    }

    const now = this.now()
    const next: Instance<S, D> = {
      ...instance,
      state: spec.to,
      version: instance.version + 1,
      enteredAt: now,
      deadline: this.deadlineFor(spec.to, now),
      history: [...instance.history, { from: instance.state, to: spec.to, event, at: now, actor: options.actor }]
    }
    await this.store.save(next as Instance<string, unknown>, instance.version)
    // Effects run only after the new state is durable, never for a change that didn't happen.
    await this.runEnter({ ...ctx, instance: next })
    return next
  }

  /**
   * Fires every deadline that is due. Call it from a scheduler (cron,
   * setInterval, a queue). Safe to run on several instances at once: if a
   * person or another worker moved the instance first, the deadline no
   * longer applies and it is skipped.
   */
  async processDue(limit = 100): Promise<{ fired: Array<{ id: string; event: string; to: string }>; skipped: number }> {
    const now = this.now()
    const fired: Array<{ id: string; event: string; to: string }> = []
    let skipped = 0
    for (const due of await this.store.due(now, limit)) {
      try {
        const next = await this.send(due.id, due.deadline!.event as E, { actor: 'system:timeout', expectedVersion: due.version })
        fired.push({ id: due.id, event: due.deadline!.event, to: next.state })
      } catch (err) {
        if (err instanceof VersionConflictError || err instanceof InvalidTransitionError || err instanceof GuardRejectedError) skipped++
        else throw err
      }
    }
    return { fired, skipped }
  }

  private deadlineFor(state: S, from: Date): Instance<S, D>['deadline'] {
    const t = this.definition.states[state].timeout
    return t ? { at: new Date(from.getTime() + t.afterMs), event: t.event } : undefined
  }

  private async load(id: string): Promise<Instance<S, D>> {
    const i = await this.store.get(id)
    if (!i || i.workflow !== this.definition.name) throw new RangeError(`instance ${id} not found in workflow ${this.definition.name}`)
    return i as Instance<S, D>
  }

  private async runEnter(ctx: TransitionContext<S, E, D>) {
    const hook = this.definition.states[ctx.to].onEnter
    if (!hook) return
    try {
      await hook(ctx)
    } catch (err) {
      // The transition already happened; an effect failing must not pretend otherwise.
      if (this.onEffectError) this.onEffectError(err, ctx)
      else throw err
    }
  }
}
