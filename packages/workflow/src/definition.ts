/** Context available to guards and effects. */
export interface TransitionContext<S extends string, E extends string, D> {
  instance: Instance<S, D>
  event: E
  from: S
  to: S
  actor?: string
  payload?: unknown
}

export interface TransitionSpec<S extends string, E extends string, D> {
  to: S
  /** Return true to allow, or a string explaining why not (shown to the user). */
  guard?: (ctx: TransitionContext<S, E, D>) => boolean | string | Promise<boolean | string>
  /** Who may send this event (matched against `actor` roles you pass). Empty = anyone. */
  roles?: string[]
}

export interface StateSpec<S extends string, E extends string, D> {
  on?: Partial<Record<E, S | TransitionSpec<S, E, D>>>
  /** Fire `event` automatically if the instance is still in this state after `afterMs`. */
  timeout?: { afterMs: number; event: E }
  final?: boolean
  /** Runs after the instance has been saved in this state. */
  onEnter?: (ctx: TransitionContext<S, E, D>) => void | Promise<void>
}

export interface WorkflowDefinition<S extends string, E extends string, D = unknown> {
  name: string
  initial: S
  states: Record<S, StateSpec<S, E, D>>
}

export interface HistoryEntry<S extends string> {
  from: S | null
  to: S
  event: string
  at: Date
  actor?: string
}

export interface Instance<S extends string, D = unknown> {
  id: string
  workflow: string
  state: S
  data: D
  version: number
  enteredAt: Date
  /** Pending automatic transition, if the current state has a timeout. */
  deadline?: { at: Date; event: string }
  history: Array<HistoryEntry<S>>
}

export class WorkflowDefinitionError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid workflow: ${problems.join('; ')}`)
    this.name = 'WorkflowDefinitionError'
  }
}

export function normalizeTransition<S extends string, E extends string, D>(t: S | TransitionSpec<S, E, D>): TransitionSpec<S, E, D> {
  return typeof t === 'string' ? { to: t } : t
}

/**
 * Checks the definition before it ever runs: unknown targets, final states
 * with exits, timeouts that point to events the state doesn't handle, and
 * states nothing can reach.
 */
export function defineWorkflow<S extends string, E extends string, D = unknown>(def: WorkflowDefinition<S, E, D>): WorkflowDefinition<S, E, D> {
  const problems: string[] = []
  const names = Object.keys(def.states) as S[]
  if (!names.includes(def.initial)) problems.push(`initial state "${def.initial}" is not defined`)
  for (const name of names) {
    const st = def.states[name]
    const on = Object.entries(st.on ?? {}) as Array<[E, S | TransitionSpec<S, E, D>]>
    if (st.final && (on.length || st.timeout)) problems.push(`final state "${name}" must not have transitions or a timeout`)
    if (!st.final && !on.length) problems.push(`state "${name}" has no way out; mark it final`)
    for (const [event, t] of on) {
      const to = normalizeTransition(t).to
      if (!names.includes(to)) problems.push(`"${name}" --${event}--> unknown state "${to}"`)
    }
    if (st.timeout) {
      if (!(st.timeout.afterMs > 0)) problems.push(`"${name}" timeout must be positive`)
      if (!(st.on && st.timeout.event in st.on)) problems.push(`"${name}" timeout fires "${st.timeout.event}", which the state does not handle`)
    }
  }
  const reachable = new Set<S>([def.initial])
  const queue = [def.initial]
  while (queue.length) {
    const s = queue.pop()!
    for (const t of Object.values(def.states[s]?.on ?? {}) as Array<S | TransitionSpec<S, E, D>>) {
      const to = normalizeTransition(t).to
      if (!reachable.has(to)) {
        reachable.add(to)
        queue.push(to)
      }
    }
  }
  for (const n of names) if (!reachable.has(n)) problems.push(`state "${n}" is unreachable`)
  if (problems.length) throw new WorkflowDefinitionError(problems)
  return def
}

/** Mermaid `stateDiagram-v2` source: paste it into a README or docs and GitHub renders it. */
export function toMermaid<S extends string, E extends string, D>(def: WorkflowDefinition<S, E, D>): string {
  const lines = ['stateDiagram-v2', `  [*] --> ${def.initial}`]
  for (const [name, st] of Object.entries(def.states) as Array<[S, StateSpec<S, E, D>]>) {
    for (const [event, t] of Object.entries(st.on ?? {}) as Array<[E, S | TransitionSpec<S, E, D>]>) {
      const spec = normalizeTransition(t)
      const auto = st.timeout?.event === event ? ` (after ${formatDuration(st.timeout.afterMs)})` : ''
      lines.push(`  ${name} --> ${spec.to}: ${event}${auto}`)
    }
    if (st.final) lines.push(`  ${name} --> [*]`)
  }
  return lines.join('\n')
}

function formatDuration(ms: number): string {
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000}d`
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`
  if (ms % 60_000 === 0) return `${ms / 60_000}min`
  return `${ms / 1000}s`
}
