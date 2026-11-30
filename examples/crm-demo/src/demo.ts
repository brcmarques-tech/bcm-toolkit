import Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'

import { AnthropicProvider, MockProvider, createRouter, defineTask, untrustedInputRules, wrapUntrusted, type Provider } from '@bcm/ai-router'
import {
  ContactImporter,
  Crm,
  IMPORT_FIELDS,
  InMemoryCrmStore,
  dailyDigest,
  forecast,
  funnel,
  winStats,
  type ColumnMapper,
  type Pipeline
} from '@bcm/crm'

/**
 * Two packages working together: the CRM imports a messy spreadsheet and
 * asks @bcm/ai-router to map its columns. Runs offline with a scripted
 * provider; set ANTHROPIC_API_KEY to use Claude instead.
 */

// --- AI column mapper ------------------------------------------------------
// Every field required, "" when no column fits: the most portable shape for structured outputs.
const Mapping = z.object(Object.fromEntries(IMPORT_FIELDS.map(f => [f, z.string()])))

const mapColumns = defineTask({
  name: 'spreadsheet-header-matching',
  version: '1',
  chain: [process.env.ANTHROPIC_API_KEY ? { provider: 'anthropic', model: 'claude-opus-5-5' } : { provider: 'offline', model: 'scripted' }],
  system: [
    `Match spreadsheet columns to CRM fields: ${IMPORT_FIELDS.join(', ')}. For each field answer with the exact column header, or an empty string when no column fits. Use each column at most once.`,
    untrustedInputRules()
  ].join('\n\n'),
  schema: {
    type: 'object',
    properties: Object.fromEntries(IMPORT_FIELDS.map(f => [f, { type: 'string' }])),
    required: [...IMPORT_FIELDS],
    additionalProperties: false
  },
  parse: out => Mapping.parse(out),
  effort: 'low'
})

const providers: Provider[] = process.env.ANTHROPIC_API_KEY
  ? [new AnthropicProvider({ client: new Anthropic() })]
  : [new MockProvider('offline', [{ json: { name: 'Quem', email: 'Contato (e-mail)', phone: 'Zap', company: 'Onde trabalha', source: '', tags: '', dealTitle: '', dealValue: 'Quanto quer gastar', notes: 'Conversa' } }])]
const ai = createRouter({ providers })

const aiMapper: ColumnMapper = async ({ headers, sample }) => {
  const { data } = await ai.run(mapColumns, {
    messages: [{ role: 'user', content: wrapUntrusted(JSON.stringify({ headers, sample })) }]
  })
  return Object.fromEntries(Object.entries(data).filter(([, v]) => v)) as Record<string, string>
}

// --- CRM -------------------------------------------------------------------
const pipeline: Pipeline = {
  id: 'sales',
  name: 'Vendas',
  stages: [
    { id: 'lead', name: 'Lead', probability: 0.1 },
    { id: 'meeting', name: 'Reunião', probability: 0.3 },
    { id: 'proposal', name: 'Proposta', probability: 0.6 }
  ]
}
const store = new InMemoryCrmStore()
const crm = new Crm({
  store,
  pipelines: [pipeline],
  automations: { onStageEnter: [{ stageId: 'proposal', title: 'Cobrar retorno da proposta', dueInDays: 2 }] }
})

// Headers no keyword list would recognise; the mapper sorts them out.
const sheet = [
  'Quem;Contato (e-mail);Zap;Onde trabalha;Quanto quer gastar;Conversa',
  'ana souza;ana@example.com;(11) 91234-5678;Studio Ana;"R$ 2.400,00";Viu o anúncio no Instagram',
  'Bruno Lima;bruno@example.com;;Loja do Bruno;1200;',
  'Carla Dias;;(21) 99876-5432;Café da Carla;900;Indicação da Ana',
  'sem contato;;;;;'
].join('\n')

const importer = new ContactImporter(crm, { mapper: aiMapper, defaultSource: 'planilha' })
const report = await importer.run(sheet, { createDeals: { pipelineId: 'sales', ownerId: 'bruno' } })
if (report.mapperError) console.warn('AI mapping failed, keyword matching used instead:', report.mapperError.message)
console.log('Import:', { mapping: report.mapping, via: report.mappingSource, created: report.contactsCreated, deals: report.dealsCreated, skipped: report.skipped })

const [ana, bruno, carla] = await store.listDeals()
await crm.moveDeal(ana!.id, 'proposal')
await crm.moveDeal(bruno!.id, 'meeting')
await crm.win(ana!.id)
await crm.lose(carla!.id, 'Sem orçamento agora')

const brl = (cents: number) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
const f = forecast(pipeline, await store.listDeals())
console.log('Forecast:', f.stages.map(s => `${s.name}: ${s.deals} (${brl(s.valueCents)} → ${brl(s.weightedCents)})`).join(' | '), `| weighted total ${brl(f.weightedCents)}`)
console.log('Funnel:', funnel(pipeline, await store.listDeals(), await store.listEvents()).map(s => `${s.name} ${s.reached}`).join(' → '))
const stats = winStats(await store.listDeals(), { from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) })
console.log('Results:', { won: stats.won, lost: stats.lost, winRate: stats.winRate, wonValue: brl(stats.wonValueCents), lossReasons: stats.lossReasons })
const digest = dailyDigest({ tasks: await store.listTasks({ ownerId: 'bruno' }), deals: await store.listDeals({ status: 'open' }), now: new Date() })
console.log('Digest for bruno:', { overdue: digest.overdue.length, dueToday: digest.dueToday.map(t => t.title), stale: digest.stale.length })
