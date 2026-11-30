import { describe, expect, it } from 'vitest'

import {
  ConflictError,
  Crm,
  CrmRuleError,
  dailyDigest,
  definePipeline,
  forecast,
  funnel,
  InMemoryCrmStore,
  normalizeName,
  normalizePhone,
  staleDeals,
  winStats,
  type Pipeline
} from '../src/index.js'

const DAY = 86_400_000

const pipeline: Pipeline = {
  id: 'sales',
  name: 'Vendas',
  stages: [
    { id: 'lead', name: 'Lead', probability: 0.1 },
    { id: 'demo', name: 'Demonstração', probability: 0.4 },
    { id: 'proposal', name: 'Proposta', probability: 0.7 }
  ]
}

function setup(start = new Date('2026-12-01T12:00:00Z')) {
  const clock = { now: start }
  let seq = 0
  const store = new InMemoryCrmStore()
  const crm = new Crm({
    store,
    pipelines: [pipeline],
    automations: { onStageEnter: [{ stageId: 'demo', title: 'Enviar gravação da demo', dueInDays: 1 }] },
    now: () => clock.now,
    newId: () => `id${++seq}`
  })
  const advance = (days: number) => (clock.now = new Date(clock.now.getTime() + days * DAY))
  return { crm, store, clock, advance }
}

async function contactAndDeal(crm: Crm, value = 100_000, name = 'Ana Souza') {
  const { contact } = await crm.upsertContact({ name, email: `${name.split(' ')[0]!.toLowerCase()}@example.com` })
  const deal = await crm.createDeal({ pipelineId: 'sales', title: `Plano anual — ${name}`, contactId: contact.id, valueCents: value, ownerId: 'u1' })
  return { contact, deal }
}

describe('contacts', () => {
  it('normalises and deduplicates by email or phone', async () => {
    const { crm } = setup()
    const a = await crm.upsertContact({ name: '  ana   de souza ', email: 'ANA@Example.com ', phone: '(11) 91234-5678' })
    const sameEmail = await crm.upsertContact({ name: 'Ana', email: 'ana@example.com' })
    const samePhone = await crm.upsertContact({ name: 'A. Souza', phone: '+55 11 91234-5678' })

    expect(a).toMatchObject({ created: true, contact: { name: 'Ana de Souza', email: 'ana@example.com', phone: '5511912345678' } })
    expect(sameEmail).toMatchObject({ created: false, contact: { id: a.contact.id } })
    expect(samePhone).toMatchObject({ created: false, contact: { id: a.contact.id } })
  })

  it('normalises phones and names', () => {
    expect(normalizePhone('011 3333-4444')).toBe('551133334444')
    expect(normalizePhone('+1 (415) 555-0100')).toBe('14155550100')
    expect(normalizePhone('123')).toBeUndefined()
    expect(normalizeName('MARIA DAS DORES')).toBe('Maria das Dores')
    expect(normalizeName('IBM  Brasil')).toBe('IBM Brasil')
  })
})

describe('deals', () => {
  it('records every change in the audit trail', async () => {
    const { crm, store } = setup()
    const { deal } = await contactAndDeal(crm)
    await crm.moveDeal(deal.id, 'demo', { actorId: 'u1' })
    await crm.updateValue(deal.id, 120_000)
    await crm.addNote(deal.id, 'Pediu desconto à vista')
    await crm.win(deal.id)

    const types = (await store.listEvents(deal.id)).map(e => e.type)
    expect(types).toEqual(['created', 'stage_changed', 'value_changed', 'note', 'won'])
    expect((await store.getDeal(deal.id))!).toMatchObject({ status: 'won', valueCents: 120_000, version: 5 })
  })

  it('enforces the rules: lost needs a reason, closed deals must be reopened before moving', async () => {
    const { crm } = setup()
    const { deal } = await contactAndDeal(crm)
    await expect(crm.lose(deal.id, '  ')).rejects.toBeInstanceOf(CrmRuleError)
    await crm.lose(deal.id, 'Preço')
    await expect(crm.moveDeal(deal.id, 'demo')).rejects.toThrow(/reopen/)
    const reopened = await crm.reopen(deal.id)
    expect(reopened).toMatchObject({ status: 'open', lostReason: undefined, stageId: 'lead' })
    await expect(crm.moveDeal(deal.id, 'nope')).rejects.toThrow(/does not exist/)
  })

  it('detects concurrent edits through the version', async () => {
    const { crm } = setup()
    const { deal } = await contactAndDeal(crm)
    await crm.moveDeal(deal.id, 'demo', { expectedVersion: deal.version })
    // a second user still holding the old version
    await expect(crm.moveDeal(deal.id, 'proposal', { expectedVersion: deal.version })).rejects.toBeInstanceOf(ConflictError)
  })

  it('the store refuses a write based on a stale read, even without expectedVersion', async () => {
    const { crm, store } = setup()
    const { deal } = await contactAndDeal(crm)
    const staleRead = (await store.getDeal(deal.id))!
    await crm.moveDeal(deal.id, 'demo') // someone else saves first
    await expect(store.updateDeal({ ...staleRead, title: 'x', version: staleRead.version + 1 })).rejects.toBeInstanceOf(ConflictError)
  })

  it('rolls a command back completely when any of its writes fails', async () => {
    const { crm, store } = setup()
    const { deal } = await contactAndDeal(crm)
    const append = store.appendEvent.bind(store)
    let failNext = true
    store.appendEvent = async e => {
      if (failNext && e.type === 'stage_changed') {
        failNext = false
        throw new Error('db hiccup')
      }
      return append(e)
    }

    await expect(crm.moveDeal(deal.id, 'demo')).rejects.toThrow('db hiccup')
    expect((await store.getDeal(deal.id))!).toMatchObject({ stageId: 'lead', version: 1 })
    expect(await store.listTasks({ dealId: deal.id })).toEqual([])

    // the retry is not a no-op: the deal moves, the event is written and the automation runs
    await crm.moveDeal(deal.id, 'demo')
    expect((await store.listEvents(deal.id)).map(e => e.type)).toEqual(['created', 'stage_changed'])
    expect(await store.listTasks({ dealId: deal.id })).toHaveLength(1)
  })

  it('validates the value given when winning', async () => {
    const { crm } = setup()
    const { deal } = await contactAndDeal(crm)
    await expect(crm.win(deal.id, { valueCents: -1 })).rejects.toBeInstanceOf(CrmRuleError)
    await expect(crm.win(deal.id, { valueCents: 10.5 })).rejects.toBeInstanceOf(CrmRuleError)
  })

  it('rejects invalid pipelines and values', () => {
    expect(() => definePipeline({ id: 'x', name: 'x', stages: [] })).toThrow(CrmRuleError)
    expect(() => definePipeline({ id: 'x', name: 'x', stages: [{ id: 'a', name: 'a', probability: 2 }] })).toThrow(/probability/)
    const { crm } = setup()
    return expect(crm.createDeal({ pipelineId: 'sales', title: 'x', contactId: 'missing' })).rejects.toThrow(/not found/)
  })
})

describe('automations and tasks', () => {
  it('creates the stage follow-up once, even if the deal re-enters the stage', async () => {
    const { crm, store, clock } = setup()
    const { deal } = await contactAndDeal(crm)
    await crm.moveDeal(deal.id, 'demo')
    await crm.moveDeal(deal.id, 'lead')
    await crm.moveDeal(deal.id, 'demo')

    const tasks = await store.listTasks({ dealId: deal.id })
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({ title: 'Enviar gravação da demo', ownerId: 'u1', dueAt: new Date(clock.now.getTime() + DAY) })
  })

  it('closes automatic tasks when the deal closes, and completing a task counts as activity', async () => {
    const { crm, store, advance } = setup()
    const { deal } = await contactAndDeal(crm)
    await crm.moveDeal(deal.id, 'demo')
    const manual = await crm.addTask({ title: 'Ligar', dueAt: new Date(), dealId: deal.id })
    advance(3)
    await crm.completeTask(manual.id)
    expect((await store.getDeal(deal.id))!.lastActivityAt).toEqual(new Date('2026-12-04T12:00:00Z'))

    await crm.win(deal.id)
    expect(await store.listTasks({ dealId: deal.id, open: true })).toEqual([])
  })
})

describe('metrics', () => {
  async function scenario() {
    const ctx = setup()
    const { crm } = ctx
    const a = (await contactAndDeal(crm, 100_000, 'Ana Souza')).deal
    const b = (await contactAndDeal(crm, 50_000, 'Bruno Lima')).deal
    const c = (await contactAndDeal(crm, 30_000, 'Carla Dias')).deal
    const d = (await contactAndDeal(crm, 20_000, 'Davi Rocha')).deal
    await crm.moveDeal(a.id, 'proposal') // skips demo
    await crm.moveDeal(b.id, 'demo')
    ctx.advance(10)
    await crm.win(a.id)
    await crm.lose(c.id, 'Preço')
    await crm.lose(d.id, 'preço ')
    return { ...ctx, ids: { a: a.id, b: b.id, c: c.id, d: d.id } }
  }

  it('forecasts open value per stage, weighted by probability', async () => {
    const { store } = await scenario()
    const f = forecast(pipeline, await store.listDeals())
    expect(f.stages.map(s => [s.stageId, s.deals, s.valueCents, s.weightedCents])).toEqual([
      ['lead', 0, 0, 0],
      ['demo', 1, 50_000, 20_000],
      ['proposal', 0, 0, 0]
    ])
    expect(f).toMatchObject({ totalCents: 50_000, weightedCents: 20_000 })
  })

  it('computes win rate, cycle time and loss reasons', async () => {
    const { store } = await scenario()
    const stats = winStats(await store.listDeals(), { from: new Date('2026-12-01'), to: new Date('2027-01-01') })
    expect(stats).toMatchObject({ won: 1, lost: 2, wonValueCents: 100_000, averageDaysToWin: 10 })
    expect(stats.winRate).toBeCloseTo(1 / 3)
    expect(stats.lossReasons).toEqual([{ reason: 'preço', count: 2 }])
  })

  it('builds the funnel from the audit trail, counting skipped stages as passed', async () => {
    const { store } = await scenario()
    const steps = funnel(pipeline, await store.listDeals(), await store.listEvents())
    expect(steps.map(s => [s.stageId, s.reached])).toEqual([
      ['lead', 4],
      ['demo', 2],
      ['proposal', 1]
    ])
    expect(steps[0]!.conversionToNext).toBe(0.5)
    expect(steps[2]!.conversionToNext).toBe(1)
  })

  it('a deal won, reopened and then lost counts as lost in the funnel and in the stats', async () => {
    const { crm, store } = setup()
    const { deal } = await contactAndDeal(crm)
    await crm.win(deal.id)
    await crm.reopen(deal.id)
    await crm.lose(deal.id, 'Desistiu')
    const deals = await store.listDeals()
    const steps = funnel(pipeline, deals, await store.listEvents())
    expect(steps.map(s => s.reached)).toEqual([1, 0, 0])
    expect(winStats(deals, { from: new Date('2026-01-01'), to: new Date('2028-01-01') })).toMatchObject({ won: 0, lost: 1 })
  })

  it('finds deals going cold and builds the daily digest in local time', async () => {
    const { crm, store, clock, ids } = await scenario()
    const stale = staleDeals(await store.listDeals(), clock.now, 7)
    expect(stale.map(s => s.deal.id)).toEqual([ids.b])
    expect(stale[0]!.daysWithoutActivity).toBe(10)

    // 2026-12-11 12:00Z is 09:00 in Brasília
    await crm.addTask({ title: 'atrasada', dueAt: new Date('2026-12-11T02:00:00Z') }) // 23:00 on the 10th, local
    await crm.addTask({ title: 'hoje', dueAt: new Date('2026-12-11T22:00:00Z') })
    await crm.addTask({ title: 'amanhã', dueAt: new Date('2026-12-12T04:00:00Z') }) // 01:00 on the 12th, local
    const digest = dailyDigest({ tasks: await store.listTasks(), deals: await store.listDeals(), now: clock.now })
    expect(digest.overdue.map(t => t.title)).toContain('atrasada')
    expect(digest.dueToday.map(t => t.title)).toEqual(['hoje'])
    expect(digest.stale).toHaveLength(1)
  })
})
