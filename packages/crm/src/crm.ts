import { randomUUID } from 'node:crypto'

import { normalizeEmail, normalizeName, normalizePhone } from './contact.js'
import { ConflictError, NotFoundError, type CrmStore } from './store.js'
import type { Contact, Deal, DealEvent, Pipeline, Task } from './types.js'

export class CrmRuleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CrmRuleError'
  }
}

/** "When a deal enters stage X, create task Y due in N days." */
export interface StageTaskRule {
  stageId: string
  title: string
  dueInDays: number
}

export interface CrmOptions {
  store: CrmStore
  pipelines: Pipeline[]
  automations?: { onStageEnter?: StageTaskRule[] }
  now?: () => Date
  newId?: () => string
}

export interface NewContact {
  name: string
  email?: string
  phone?: string
  company?: string
  source?: string
  tags?: string[]
}

export interface NewDeal {
  pipelineId: string
  title: string
  contactId: string
  valueCents?: number
  ownerId?: string
  /** Defaults to the pipeline's first stage. */
  stageId?: string
  expectedCloseDate?: Date
}

/** Who did it, for the audit trail. */
export interface Actor {
  actorId?: string
}

const DAY = 86_400_000

export function definePipeline(pipeline: Pipeline): Pipeline {
  if (!pipeline.stages.length) throw new CrmRuleError(`pipeline ${pipeline.id} has no stages`)
  const ids = new Set<string>()
  for (const s of pipeline.stages) {
    if (ids.has(s.id)) throw new CrmRuleError(`duplicate stage id ${s.id}`)
    if (!(s.probability >= 0 && s.probability <= 1)) throw new CrmRuleError(`stage ${s.id}: probability must be between 0 and 1`)
    ids.add(s.id)
  }
  return pipeline
}

/**
 * The CRM's write side. Every change goes through here so the deal, its
 * audit trail and its automations stay consistent; reads can go straight
 * to the store or to the metrics functions.
 */
export class Crm {
  private readonly store: CrmStore
  private readonly pipelines: Map<string, Pipeline>
  private readonly now: () => Date
  private readonly newId: () => string

  constructor(private readonly options: CrmOptions) {
    this.store = options.store
    this.pipelines = new Map(options.pipelines.map(p => [p.id, definePipeline(p)]))
    this.now = options.now ?? (() => new Date())
    this.newId = options.newId ?? randomUUID
  }

  pipeline(id: string): Pipeline {
    const p = this.pipelines.get(id)
    if (!p) throw new NotFoundError('pipeline', id)
    return p
  }

  /**
   * Creates a contact, or returns the existing one with the same email or
   * phone (`created: false`), so imports and forms don't pile up duplicates.
   */
  async upsertContact(input: NewContact): Promise<{ contact: Contact; created: boolean }> {
    const email = normalizeEmail(input.email)
    const phone = normalizePhone(input.phone)
    if (!input.name.trim()) throw new CrmRuleError('contact name is required')
    if (email || phone) {
      const [existing] = await this.store.findContacts({ email, phone })
      if (existing) return { contact: existing, created: false }
    }
    const contact: Contact = {
      id: this.newId(),
      name: normalizeName(input.name),
      email,
      phone,
      company: input.company?.trim() || undefined,
      source: input.source,
      tags: [...new Set(input.tags ?? [])],
      createdAt: this.now()
    }
    await this.store.insertContact(contact)
    return { contact, created: true }
  }

  /** The contact an import or form would merge into, if any (same normalised email or phone). */
  async findExistingContact(input: { email?: string; phone?: string }): Promise<Contact | undefined> {
    const email = normalizeEmail(input.email)
    const phone = normalizePhone(input.phone)
    if (!email && !phone) return undefined
    return (await this.store.findContacts({ email, phone }))[0]
  }

  async createDeal(input: NewDeal & Actor): Promise<Deal> {
    return this.store.transaction(() => this.createDealTx(input))
  }

  private async createDealTx(input: NewDeal & Actor): Promise<Deal> {
    const pipeline = this.pipeline(input.pipelineId)
    const stageId = input.stageId ?? pipeline.stages[0]!.id
    this.stage(pipeline, stageId)
    if (!(await this.store.getContact(input.contactId))) throw new NotFoundError('contact', input.contactId)
    const value = input.valueCents ?? 0
    if (!Number.isSafeInteger(value) || value < 0) throw new CrmRuleError('deal value must be a non-negative integer of cents')

    const now = this.now()
    const deal: Deal = {
      id: this.newId(),
      pipelineId: pipeline.id,
      title: input.title.trim(),
      contactId: input.contactId,
      ownerId: input.ownerId,
      valueCents: value,
      stageId,
      status: 'open',
      expectedCloseDate: input.expectedCloseDate,
      createdAt: now,
      updatedAt: now,
      stageEnteredAt: now,
      lastActivityAt: now,
      version: 1
    }
    await this.store.insertDeal(deal)
    await this.event(deal, 'created', input, { toStageId: stageId, toValueCents: value })
    await this.runStageAutomations(deal)
    return deal
  }

  /** Moves an open deal to another stage. Pass the version you read to detect concurrent edits. */
  async moveDeal(dealId: string, toStageId: string, opts: Actor & { expectedVersion?: number } = {}): Promise<Deal> {
    return this.store.transaction(() => this.moveDealTx(dealId, toStageId, opts))
  }

  private async moveDealTx(dealId: string, toStageId: string, opts: Actor & { expectedVersion?: number }): Promise<Deal> {
    const deal = await this.openDeal(dealId, opts.expectedVersion)
    if (deal.stageId === toStageId) return deal
    this.stage(this.pipeline(deal.pipelineId), toStageId)
    const from = deal.stageId
    const now = this.now()
    const updated = await this.save({ ...deal, stageId: toStageId, stageEnteredAt: now, lastActivityAt: now })
    await this.event(updated, 'stage_changed', opts, { fromStageId: from, toStageId })
    await this.runStageAutomations(updated)
    return updated
  }

  async updateValue(dealId: string, valueCents: number, opts: Actor & { expectedVersion?: number } = {}): Promise<Deal> {
    return this.store.transaction(() => this.updateValueTx(dealId, valueCents, opts))
  }

  private async updateValueTx(dealId: string, valueCents: number, opts: Actor & { expectedVersion?: number }): Promise<Deal> {
    if (!Number.isSafeInteger(valueCents) || valueCents < 0) throw new CrmRuleError('deal value must be a non-negative integer of cents')
    const deal = await this.getDeal(dealId, opts.expectedVersion)
    if (deal.valueCents === valueCents) return deal
    const updated = await this.save({ ...deal, valueCents, lastActivityAt: this.now() })
    await this.event(updated, 'value_changed', opts, { fromValueCents: deal.valueCents, toValueCents: valueCents })
    return updated
  }

  async win(dealId: string, opts: Actor & { expectedVersion?: number; valueCents?: number } = {}): Promise<Deal> {
    if (opts.valueCents !== undefined && (!Number.isSafeInteger(opts.valueCents) || opts.valueCents < 0)) {
      throw new CrmRuleError('deal value must be a non-negative integer of cents')
    }
    return this.store.transaction(() => this.winTx(dealId, opts))
  }

  private async winTx(dealId: string, opts: Actor & { expectedVersion?: number; valueCents?: number }): Promise<Deal> {
    const deal = await this.openDeal(dealId, opts.expectedVersion)
    const now = this.now()
    const updated = await this.save({ ...deal, status: 'won', valueCents: opts.valueCents ?? deal.valueCents, closedAt: now, lastActivityAt: now })
    await this.event(updated, 'won', opts, { toValueCents: updated.valueCents })
    await this.closeOpenTasks(dealId, now)
    return updated
  }

  /** A lost deal must say why: that's what makes the loss report useful. */
  async lose(dealId: string, reason: string, opts: Actor & { expectedVersion?: number } = {}): Promise<Deal> {
    if (!reason.trim()) throw new CrmRuleError('a lost deal needs a reason')
    return this.store.transaction(() => this.loseTx(dealId, reason, opts))
  }

  private async loseTx(dealId: string, reason: string, opts: Actor & { expectedVersion?: number }): Promise<Deal> {
    const deal = await this.openDeal(dealId, opts.expectedVersion)
    const now = this.now()
    const updated = await this.save({ ...deal, status: 'lost', lostReason: reason.trim(), closedAt: now, lastActivityAt: now })
    await this.event(updated, 'lost', opts, { text: reason.trim() })
    await this.closeOpenTasks(dealId, now)
    return updated
  }

  /** Brings a won or lost deal back to its last stage. */
  async reopen(dealId: string, opts: Actor & { expectedVersion?: number } = {}): Promise<Deal> {
    return this.store.transaction(() => this.reopenTx(dealId, opts))
  }

  private async reopenTx(dealId: string, opts: Actor & { expectedVersion?: number }): Promise<Deal> {
    const deal = await this.getDeal(dealId, opts.expectedVersion)
    if (deal.status === 'open') throw new CrmRuleError('deal is already open')
    const now = this.now()
    const updated = await this.save({ ...deal, status: 'open', lostReason: undefined, closedAt: undefined, stageEnteredAt: now, lastActivityAt: now })
    await this.event(updated, 'reopened', opts, { toStageId: updated.stageId })
    return updated
  }

  async addNote(dealId: string, text: string, opts: Actor = {}): Promise<void> {
    if (!text.trim()) throw new CrmRuleError('note is empty')
    await this.store.transaction(async () => {
      const deal = await this.getDeal(dealId)
      await this.save({ ...deal, lastActivityAt: this.now() })
      await this.event(deal, 'note', opts, { text: text.trim() })
    })
  }

  async addTask(input: { title: string; dueAt: Date; dealId?: string; contactId?: string; ownerId?: string; automationKey?: string }): Promise<Task> {
    if (!input.title.trim()) throw new CrmRuleError('task title is required')
    let ownerId = input.ownerId
    if (input.dealId) {
      const deal = await this.getDeal(input.dealId)
      ownerId ??= deal.ownerId
    }
    const task: Task = { id: this.newId(), title: input.title.trim(), dueAt: input.dueAt, dealId: input.dealId, contactId: input.contactId, ownerId, automationKey: input.automationKey, createdAt: this.now() }
    await this.store.insertTask(task)
    return task
  }

  async completeTask(taskId: string, opts: Actor = {}): Promise<Task> {
    return this.store.transaction(() => this.completeTaskTx(taskId, opts))
  }

  private async completeTaskTx(taskId: string, opts: Actor): Promise<Task> {
    const task = await this.store.getTask(taskId)
    if (!task) throw new NotFoundError('task', taskId)
    if (task.doneAt) return task
    const done = { ...task, doneAt: this.now() }
    await this.store.updateTask(done)
    if (task.dealId) {
      const deal = await this.getDeal(task.dealId)
      if (deal.status === 'open') await this.save({ ...deal, lastActivityAt: done.doneAt })
      await this.event(deal, 'task_done', opts, { text: task.title })
    }
    return done
  }

  private stage(pipeline: Pipeline, stageId: string) {
    const s = pipeline.stages.find(st => st.id === stageId)
    if (!s) throw new CrmRuleError(`stage ${stageId} does not exist in pipeline ${pipeline.id}`)
    return s
  }

  private async getDeal(id: string, expectedVersion?: number): Promise<Deal> {
    const deal = await this.store.getDeal(id)
    if (!deal) throw new NotFoundError('deal', id)
    if (expectedVersion !== undefined && deal.version !== expectedVersion) throw new ConflictError(id, expectedVersion, deal.version)
    return deal
  }

  private async openDeal(id: string, expectedVersion?: number): Promise<Deal> {
    const deal = await this.getDeal(id, expectedVersion)
    if (deal.status !== 'open') throw new CrmRuleError(`deal is ${deal.status}; reopen it first`)
    return deal
  }

  private async save(deal: Deal): Promise<Deal> {
    const next = { ...deal, version: deal.version + 1, updatedAt: this.now() }
    await this.store.updateDeal(next)
    return next
  }

  private async event(deal: Deal, type: DealEvent['type'], actor: Actor, extra: Partial<DealEvent> = {}): Promise<void> {
    await this.store.appendEvent({ id: this.newId(), dealId: deal.id, type, at: this.now(), actorId: actor.actorId, ...extra })
  }

  /** Creates the stage's follow-up tasks once per deal and stage (re-entering a stage doesn't duplicate them). */
  private async runStageAutomations(deal: Deal): Promise<void> {
    const rules = (this.options.automations?.onStageEnter ?? []).filter(r => r.stageId === deal.stageId)
    if (!rules.length) return
    const existing = new Set((await this.store.listTasks({ dealId: deal.id })).map(t => t.automationKey))
    for (const [i, rule] of rules.entries()) {
      const key = `stage:${deal.stageId}:${i}`
      if (existing.has(key)) continue
      await this.addTask({
        title: rule.title,
        dueAt: new Date(this.now().getTime() + rule.dueInDays * DAY),
        dealId: deal.id,
        ownerId: deal.ownerId,
        automationKey: key
      })
    }
  }

  private async closeOpenTasks(dealId: string, at: Date): Promise<void> {
    for (const task of await this.store.listTasks({ dealId, open: true })) {
      if (task.automationKey) await this.store.updateTask({ ...task, doneAt: at })
    }
  }
}
