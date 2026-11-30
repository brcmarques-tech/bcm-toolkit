export interface Stage {
  id: string
  name: string
  /** Chance of winning a deal in this stage, 0..1. Drives the weighted forecast. */
  probability: number
}

export interface Pipeline {
  id: string
  name: string
  /** Open stages in order. Won and lost are outcomes, not stages. */
  stages: Stage[]
}

export interface Contact {
  id: string
  name: string
  /** Lower-cased. */
  email?: string
  /** Digits only, with country code (e.g. 5511912345678). */
  phone?: string
  company?: string
  /** Where the lead came from (event, ads, referral…). */
  source?: string
  tags: string[]
  createdAt: Date
}

export type DealStatus = 'open' | 'won' | 'lost'

export interface Deal {
  id: string
  pipelineId: string
  title: string
  contactId: string
  ownerId?: string
  valueCents: number
  /** Current stage. Kept when the deal is won or lost, so you know where it closed. */
  stageId: string
  status: DealStatus
  lostReason?: string
  expectedCloseDate?: Date
  createdAt: Date
  updatedAt: Date
  /** When the deal entered its current stage. */
  stageEnteredAt: Date
  closedAt?: Date
  /** Last time anything happened on the deal (task done, note, stage change). */
  lastActivityAt: Date
  /** Incremented on every change; used for optimistic concurrency. */
  version: number
}

export interface Task {
  id: string
  dealId?: string
  contactId?: string
  ownerId?: string
  title: string
  dueAt: Date
  doneAt?: Date
  /** Set when an automation created the task, so it isn't created twice. */
  automationKey?: string
  createdAt: Date
}

export type DealEventType = 'created' | 'stage_changed' | 'value_changed' | 'won' | 'lost' | 'reopened' | 'note' | 'task_done'

/** Append-only audit trail. Metrics such as stage conversion are computed from it. */
export interface DealEvent {
  id: string
  dealId: string
  type: DealEventType
  at: Date
  actorId?: string
  fromStageId?: string
  toStageId?: string
  fromValueCents?: number
  toValueCents?: number
  text?: string
}
