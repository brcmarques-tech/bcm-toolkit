import { describe, expect, it, vi } from 'vitest'

import { ContactImporter, Crm, InMemoryCrmStore, parseCsv, resolveMapping, suggestMapping } from '../src/index.js'

const pipeline = { id: 'sales', name: 'Vendas', stages: [{ id: 'lead', name: 'Lead', probability: 0.1 }] }
const setup = () => {
  const store = new InMemoryCrmStore()
  return { store, crm: new Crm({ store, pipelines: [pipeline] }) }
}

const SHEET = [
  '﻿Nome Completo;E-mail;WhatsApp;Empresa;Valor estimado;Observações',
  'ana souza;ANA@example.com;(11) 91234-5678;Studio A;"R$ 1.500,00";"Quer plano anual; pediu ""desconto"""',
  'Bruno Lima;bruno@example.com;;Loja B;800;',
  'Ana S.;ana@example.com;;Studio A;;duplicada no arquivo',
  ';sem-nome@example.com;;;;',
  'Carla;carla@;;;;"observação',
  'com quebra de linha"',
  'Davi;;(21) 3333-4444;;dez mil;',
  ''
].join('\r\n')

describe('parseCsv', () => {
  it('handles BOM, semicolons, quotes, escaped quotes and line breaks inside fields', () => {
    const { headers, rows, delimiter } = parseCsv(SHEET)
    expect(delimiter).toBe(';')
    expect(headers[0]).toBe('Nome Completo')
    expect(rows).toHaveLength(6)
    expect(rows[0]!['Observações']).toBe('Quer plano anual; pediu "desconto"')
    expect(rows[4]!['Observações']).toBe('observação\r\ncom quebra de linha')
  })

  it('keeps spreadsheet row numbers when there are blank rows and multi-line cells', () => {
    expect(parseCsv('nome\n\nana\n"bruno\nlima"\n\ncarla\n').rowNumbers).toEqual([3, 4, 6])
  })

  it('names blank and repeated headers instead of overwriting', () => {
    expect(parseCsv('a,,a\n1,2,3').headers).toEqual(['a', 'column_2', 'a_2'])
  })

  it('rejects an unterminated quote', () => {
    expect(() => parseCsv('a\n"oops')).toThrow(RangeError)
  })
})

describe('column mapping', () => {
  it('suggests a mapping from pt-BR and English headers, accents and punctuation ignored', () => {
    expect(suggestMapping(['Nome Completo', 'E-mail', 'WhatsApp', 'Empresa', 'Valor estimado', 'Observações'])).toEqual({
      name: 'Nome Completo',
      email: 'E-mail',
      phone: 'WhatsApp',
      company: 'Empresa',
      dealValue: 'Valor estimado',
      notes: 'Observações'
    })
    expect(suggestMapping(['Full name', 'Mobile', 'Company'])).toEqual({ name: 'Full name', phone: 'Mobile', company: 'Company' })
  })

  it('validates an external mapper and fills its gaps with the heuristic', async () => {
    const mapper = vi.fn().mockResolvedValue({ name: 'Cliente', email: 'Inexistente', phone: 'Cliente' })
    const { mapping, source } = await resolveMapping(['Cliente', 'Contato principal (email)', 'Tel'], [{}], mapper)
    // the mapper's bad answers (unknown column, column used twice) are dropped; the heuristic fills email
    expect(mapping).toEqual({ name: 'Cliente', email: 'Contato principal (email)', phone: 'Tel' })
    expect(source).toBe('mixed')
  })

  it('falls back to the heuristic when the mapper fails, and says why', async () => {
    const { source, mapperError } = await resolveMapping(['Nome'], [], async () => {
      throw new Error('AI down')
    })
    expect(source).toBe('heuristic')
    expect(mapperError?.message).toBe('AI down')
  })
})

describe('ContactImporter', () => {
  it('previews exactly what run will do, row by row, without writing', async () => {
    const { crm, store } = setup()
    await crm.upsertContact({ name: 'Bruno Lima', email: 'bruno@example.com' })
    const importer = new ContactImporter(crm)

    const preview = await importer.preview(SHEET)
    expect(preview.rows.map(r => [r.line, r.status])).toEqual([
      [2, 'new'],
      [3, 'existing'],
      [4, 'duplicate_in_file'],
      [5, 'invalid'],
      [6, 'invalid'],
      [7, 'invalid']
    ])
    expect(await store.listDeals()).toEqual([])

    const report = await importer.run(SHEET, { createDeals: { pipelineId: 'sales' } })
    // every row preview marked new/existing was imported; everything else is listed with its reason
    const imported = preview.rows.filter(r => r.status === 'new' || r.status === 'existing').map(r => r.line)
    const skipped = report.skipped.map(s => s.line)
    expect(imported).toEqual([2, 3])
    expect(skipped).toEqual([4, 5, 6, 7])
    expect(report.rows).toEqual(preview.rows)
  })

  it('imports contacts and deals, including a deal for an existing contact', async () => {
    const { crm, store } = setup()
    const { contact: existing } = await crm.upsertContact({ name: 'Bruno Lima', email: 'bruno@example.com' })

    const report = await new ContactImporter(crm, { defaultSource: 'planilha' }).run(SHEET, { createDeals: { pipelineId: 'sales', ownerId: 'u1' } })

    expect(report).toMatchObject({ contactsCreated: 1, contactsExisting: 1, dealsCreated: 2, mappingSource: 'heuristic' })
    expect(report.skipped).toEqual([
      { line: 4, message: 'same email or phone as an earlier row' },
      { line: 5, message: 'missing name' },
      { line: 6, message: 'needs a valid email or phone' },
      { line: 7, message: 'unreadable value "dez mil"' }
    ])
    const anaDeal = (await store.listDeals()).find(d => d.valueCents === 150_000)!
    expect(anaDeal.ownerId).toBe('u1')
    expect((await store.listEvents(anaDeal.id)).find(e => e.type === 'note')?.text).toBe('Quer plano anual; pediu "desconto"')
    expect(await store.listDeals({ contactId: existing.id })).toHaveLength(1)
    expect((await store.findContacts({ email: 'ana@example.com' }))[0]).toMatchObject({ name: 'Ana Souza', source: 'planilha', phone: '5511912345678' })
  })

  it('validates a mapping supplied by the caller and reports it as provided', async () => {
    const { crm } = setup()
    const preview = await new ContactImporter(crm).preview(SHEET, { name: 'Nome Completo', email: 'Nope', phone: 'WhatsApp' })
    expect(preview.mapping).toEqual({ name: 'Nome Completo', phone: 'WhatsApp' })
    expect(preview.mappingSource).toBe('provided')
  })

  it('surfaces a failing mapper instead of hiding it', async () => {
    const { crm } = setup()
    const preview = await new ContactImporter(crm, { mapper: async () => Promise.reject(new Error('AI down')) }).preview(SHEET)
    expect(preview.mappingSource).toBe('heuristic')
    expect(preview.mapperError?.message).toBe('AI down')
  })
})
