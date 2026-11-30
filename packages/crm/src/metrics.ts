import type { Deal, DealEvent, Pipeline, Task } from './types.js'

const DAY = 86_400_000

export interface StageForecast {
  stageId: string
  name: string
  deals: number
  valueCents: number
  /** valueCents × stage probability. */
  weightedCents: number
}

/** Open pipeline value per stage, raw and weighted by each stage's probability. */
export function forecast(pipeline: Pipeline, deals: Deal[]): { stages: StageForecast[]; totalCents: number; weightedCents: number } {
  const stages = pipeline.stages.map(stage => {
    const inStage = deals.filter(d => d.pipelineId === pipeline.id && d.status === 'open' && d.stageId === stage.id)
    const valueCents = inStage.reduce((s, d) => s + d.valueCents, 0)
    return { stageId: stage.id, name: stage.name, deals: inStage.length, valueCents, weightedCents: Math.round(valueCents * stage.probability) }
  })
  return {
    stages,
    totalCents: stages.reduce((s, x) => s + x.valueCents, 0),
    weightedCents: stages.reduce((s, x) => s + x.weightedCents, 0)
  }
}

export interface WinStats {
  won: number
  lost: number
  /** won / (won + lost); undefined when nothing closed. */
  winRate?: number
  wonValueCents: number
  /** Average days from creation to winning. */
  averageDaysToWin?: number
  /** Lost deals grouped by reason, most frequent first. */
  lossReasons: Array<{ reason: string; count: number }>
}

/** Results of deals closed in [from, to). */
export function winStats(deals: Deal[], range: { from: Date; to: Date }): WinStats {
  const closed = deals.filter(d => d.closedAt && d.closedAt >= range.from && d.closedAt < range.to)
  const won = closed.filter(d => d.status === 'won')
  const lost = closed.filter(d => d.status === 'lost')
  const reasons = new Map<string, number>()
  for (const d of lost) {
    const key = (d.lostReason ?? '').trim().toLowerCase() || 'no reason given'
    reasons.set(key, (reasons.get(key) ?? 0) + 1)
  }
  return {
    won: won.length,
    lost: lost.length,
    winRate: closed.length ? won.length / (won.length + lost.length) : undefined,
    wonValueCents: won.reduce((s, d) => s + d.valueCents, 0),
    averageDaysToWin: won.length ? won.reduce((s, d) => s + (d.closedAt!.getTime() - d.createdAt.getTime()), 0) / won.length / DAY : undefined,
    lossReasons: [...reasons.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
  }
}

export interface FunnelStep {
  stageId: string
  name: string
  /** Deals that were ever in this stage. */
  reached: number
  /** Share of deals that reached this stage and later reached the next one (or won, for the last stage). */
  conversionToNext?: number
}

/**
 * Funnel built from the audit trail: how many deals ever reached each
 * stage, and how many moved on. Skipped stages count as reached, since a
 * deal that jumps ahead has implicitly passed them.
 */
export function funnel(pipeline: Pipeline, deals: Deal[], events: DealEvent[]): FunnelStep[] {
  const order = new Map(pipeline.stages.map((s, i) => [s.id, i]))
  const furthest = new Map<string, number>()
  const inPipeline = deals.filter(d => d.pipelineId === pipeline.id)
  const ids = new Set(inPipeline.map(d => d.id))
  // Current status, not event history: a deal won, reopened and then lost is lost.
  const won = new Set(inPipeline.filter(d => d.status === 'won').map(d => d.id))
  for (const e of events) {
    if (!ids.has(e.dealId)) continue
    const idx = e.toStageId !== undefined ? order.get(e.toStageId) : undefined
    if (idx !== undefined) furthest.set(e.dealId, Math.max(furthest.get(e.dealId) ?? -1, idx))
  }
  // A won deal completed the whole funnel.
  for (const id of won) furthest.set(id, pipeline.stages.length - 1)

  const reached = pipeline.stages.map((_, i) => [...furthest.values()].filter(f => f >= i).length)
  return pipeline.stages.map((stage, i) => {
    const next = i + 1 < pipeline.stages.length ? reached[i + 1]! : won.size
    return {
      stageId: stage.id,
      name: stage.name,
      reached: reached[i]!,
      conversionToNext: reached[i] ? next / reached[i]! : undefined
    }
  })
}

export interface StaleDeal {
  deal: Deal
  daysWithoutActivity: number
  daysInStage: number
}

/** Open deals with no activity for at least `days`. Oldest first. */
export function staleDeals(deals: Deal[], now: Date, days: number): StaleDeal[] {
  return deals
    .filter(d => d.status === 'open')
    .map(deal => ({
      deal,
      daysWithoutActivity: Math.floor((now.getTime() - deal.lastActivityAt.getTime()) / DAY),
      daysInStage: Math.floor((now.getTime() - deal.stageEnteredAt.getTime()) / DAY)
    }))
    .filter(s => s.daysWithoutActivity >= days)
    .sort((a, b) => b.daysWithoutActivity - a.daysWithoutActivity)
}

export interface Digest {
  overdue: Task[]
  dueToday: Task[]
  stale: StaleDeal[]
}

/**
 * The morning summary for one person: tasks late, tasks due today (in the
 * given UTC offset, Brasília by default) and deals going cold.
 */
export function dailyDigest(input: { tasks: Task[]; deals: Deal[]; now: Date; staleAfterDays?: number; utcOffsetMinutes?: number }): Digest {
  const offset = (input.utcOffsetMinutes ?? -180) * 60_000
  const local = new Date(input.now.getTime() + offset)
  const startOfDay = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - offset
  const endOfDay = startOfDay + DAY
  const open = input.tasks.filter(t => !t.doneAt).sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime())
  return {
    overdue: open.filter(t => t.dueAt.getTime() < startOfDay),
    dueToday: open.filter(t => t.dueAt.getTime() >= startOfDay && t.dueAt.getTime() < endOfDay),
    stale: staleDeals(input.deals, input.now, input.staleAfterDays ?? 7)
  }
}
