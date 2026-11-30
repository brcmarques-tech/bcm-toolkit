# @bcm/workflow

Persistent state machines for business processes such as orders, appointments, tickets or approvals. You describe the process once; the engine enforces it.

- **Typed states and events.** `send('o1', 'accept')` either follows a defined transition or throws `InvalidTransitionError`, which lists the events allowed in the current state.
- **Guards and roles.** A guard returns `true`, or a reason the UI can show ("wrong delivery code"). A transition can be limited to roles (only the store may *accept*).
- **Deadlines that fire on their own.** "If the store doesn't accept within 10 minutes, cancel" is one line: `timeout: { afterMs: 10 * MIN, event: 'auto_cancel' }`. Call `processDue()` from any scheduler. Several workers can run it at once: optimistic versioning makes sure a deadline fires once, and never after a person already moved the instance on.
- **After-commit effects.** `onEnter` runs only once the new state is saved. An effect that fails (an e-mail, a push) is reported through `onEffectError` and doesn't pretend the transition didn't happen.
- **History** of every transition, with actor and time; deadlines are recorded as `system:timeout`.
- **Definition checks.** Unknown targets, unreachable states, dead ends that aren't marked final, and timeouts firing events their state doesn't handle are all reported together, at startup.
- **Mermaid diagrams.** `toMermaid(definition)` renders the process for docs; automatic transitions are labelled with their delay.

No dependencies.

```ts
import { defineWorkflow, WorkflowEngine, InMemoryInstanceStore } from '@bcm/workflow'

const MIN = 60_000
const order = defineWorkflow({
  name: 'order',
  initial: 'awaiting_payment',
  states: {
    awaiting_payment: { on: { pay: 'pending', expire: 'expired' }, timeout: { afterMs: 30 * MIN, event: 'expire' } },
    pending: {
      on: { accept: { to: 'accepted', roles: ['store'] }, cancel: 'cancelled', auto_cancel: 'cancelled' },
      timeout: { afterMs: 10 * MIN, event: 'auto_cancel' },
      onEnter: ({ instance }) => notifyStore(instance.id)
    },
    accepted: { on: { deliver: { to: 'delivered', guard: ({ payload }) => payload?.code === expectedCode || 'wrong delivery code' }, cancel: 'cancelled' } },
    delivered: { final: true },
    cancelled: { final: true, onEnter: ({ instance, event }) => notifyCustomer(instance.id, event) },
    expired: { final: true }
  }
})

const engine = new WorkflowEngine(order, new InMemoryInstanceStore())   // implement InstanceStore on your DB
await engine.start(orderId, { totalCents: 4990 })
await engine.send(orderId, 'pay')
await engine.send(orderId, 'accept', { actor: storeUserId, roles: ['store'] })
setInterval(() => engine.processDue(), 30_000)
```

The order process above renders as:

```mermaid
stateDiagram-v2
  [*] --> awaiting_payment
  awaiting_payment --> pending: pay
  awaiting_payment --> expired: expire (after 30min)
  pending --> accepted: accept
  pending --> cancelled: cancel
  pending --> cancelled: auto_cancel (after 10min)
  accepted --> delivered: deliver
  accepted --> cancelled: cancel
  delivered --> [*]
  cancelled --> [*]
  expired --> [*]
```

On a database, `InstanceStore.save` must be conditional on the version (`UPDATE … WHERE id = ? AND version = ?`), and the deadline column should be indexed for `due()`.

Tests (`yarn test`) cover a full order flow with history and effects, invalid events, roles and guards, deadlines firing on time, a person beating the deadline, two workers processing deadlines concurrently, effect failures, definition validation and the Mermaid output.

## License

MIT
