import type { Contact, Deal, DealEvent, Task } from './types.js'

export class ConflictError extends Error {
  constructor(readonly dealId: string, readonly expectedVersion: number, readonly actualVersion: number) {
    super(`deal ${dealId} was changed by someone else (expected version ${expectedVersion}, found ${actualVersion})`)
    this.name = 'ConflictError'
  }
}

export class NotFoundError extends Error {
  constructor(readonly entity: string, readonly id: string) {
    super(`${entity} ${id} not found`)
    this.name = 'NotFoundError'
  }
}

export interface DealQuery {
  pipelineId?: string
  ownerId?: string
  status?: Deal['status']
  contactId?: string
}

export interface TaskQuery {
  ownerId?: string
  dealId?: string
  open?: boolean
  dueBefore?: Date
}

/**
 * Persistence. Map it onto your database tables; `updateDeal` must be a
 * conditional update (`… WHERE id = ? AND version = ?`) so concurrent edits
 * fail loudly instead of silently overwriting each other.
 */
export interface CrmStore {
  insertContact(contact: Contact): Promise<void>
  getContact(id: string): Promise<Contact | undefined>
  /** Contacts whose email or phone matches either value. */
  findContacts(match: { email?: string; phone?: string }): Promise<Contact[]>

  insertDeal(deal: Deal): Promise<void>
  getDeal(id: string): Promise<Deal | undefined>
  /** Saves `deal` (whose version is already incremented) only if the stored version is `deal.version - 1`. */
  updateDeal(deal: Deal): Promise<void>
  listDeals(query?: DealQuery): Promise<Deal[]>

  insertTask(task: Task): Promise<void>
  updateTask(task: Task): Promise<void>
  getTask(id: string): Promise<Task | undefined>
  listTasks(query?: TaskQuery): Promise<Task[]>

  appendEvent(event: DealEvent): Promise<void>
  listEvents(dealId?: string): Promise<DealEvent[]>

  /**
   * Runs `fn` atomically: either every write inside it is kept or none is.
   * Map it to a database transaction. Every Crm command runs inside one, so
   * a deal never changes without its event and its automations.
   */
  transaction<T>(fn: () => Promise<T>): Promise<T>
}

const clone = <T>(value: T): T => structuredClone(value)

export class InMemoryCrmStore implements CrmStore {
  private contacts = new Map<string, Contact>()
  private deals = new Map<string, Deal>()
  private tasks = new Map<string, Task>()
  private events: DealEvent[] = []

  async insertContact(contact: Contact) {
    this.contacts.set(contact.id, clone(contact))
  }
  async getContact(id: string) {
    const c = this.contacts.get(id)
    return c && clone(c)
  }
  async findContacts(match: { email?: string; phone?: string }) {
    return [...this.contacts.values()]
      .filter(c => (match.email && c.email === match.email) || (match.phone && c.phone === match.phone))
      .map(clone)
  }

  async insertDeal(deal: Deal) {
    this.deals.set(deal.id, clone(deal))
  }
  async getDeal(id: string) {
    const d = this.deals.get(id)
    return d && clone(d)
  }
  async updateDeal(deal: Deal) {
    const current = this.deals.get(deal.id)
    if (!current) throw new NotFoundError('deal', deal.id)
    if (current.version !== deal.version - 1) throw new ConflictError(deal.id, deal.version - 1, current.version)
    this.deals.set(deal.id, clone(deal))
  }
  async listDeals(q: DealQuery = {}) {
    return [...this.deals.values()]
      .filter(d => (!q.pipelineId || d.pipelineId === q.pipelineId) && (!q.ownerId || d.ownerId === q.ownerId) && (!q.status || d.status === q.status) && (!q.contactId || d.contactId === q.contactId))
      .map(clone)
  }

  async insertTask(task: Task) {
    this.tasks.set(task.id, clone(task))
  }
  async updateTask(task: Task) {
    if (!this.tasks.has(task.id)) throw new NotFoundError('task', task.id)
    this.tasks.set(task.id, clone(task))
  }
  async getTask(id: string) {
    const t = this.tasks.get(id)
    return t && clone(t)
  }
  async listTasks(q: TaskQuery = {}) {
    return [...this.tasks.values()]
      .filter(
        t =>
          (!q.ownerId || t.ownerId === q.ownerId) &&
          (!q.dealId || t.dealId === q.dealId) &&
          (q.open === undefined || q.open === !t.doneAt) &&
          (!q.dueBefore || t.dueAt < q.dueBefore)
      )
      .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime())
      .map(clone)
  }

  async appendEvent(event: DealEvent) {
    this.events.push(clone(event))
  }
  async listEvents(dealId?: string) {
    return this.events.filter(e => !dealId || e.dealId === dealId).map(clone)
  }

  /** Snapshot and restore. Fine for tests and single-process use; not for concurrent transactions. */
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const snapshot = clone({ contacts: this.contacts, deals: this.deals, tasks: this.tasks, events: this.events })
    try {
      return await fn()
    } catch (err) {
      Object.assign(this, snapshot)
      throw err
    }
  }
}
