import { normalizeEmail, normalizePhone } from '../contact.js'
import type { Crm } from '../crm.js'
import type { Contact } from '../types.js'
import { parseCsv } from './csv.js'
import { resolveMapping, validateMapping, type ColumnMapper, type ColumnMapping, type MappingSource } from './mapping.js'

export type RowStatus =
  /** A new contact will be created. */
  | 'new'
  /** The contact already exists in the CRM (same email or phone); a deal is still created for the row when requested. */
  | 'existing'
  /** An earlier row of the same file has the same email or phone; the row is skipped. */
  | 'duplicate_in_file'
  /** Missing or unreadable data; the row is skipped. */
  | 'invalid'

export interface ImportRow {
  /** Row number as a spreadsheet app shows it (header = row 1). */
  line: number
  status: RowStatus
  problem?: string
  name?: string
  email?: string
  phone?: string
  valueCents?: number
}

export interface ImportPreview {
  headers: string[]
  mapping: ColumnMapping
  mappingSource: MappingSource
  mapperError?: Error
  rows: ImportRow[]
}

export interface ImportReport extends ImportPreview {
  contactsCreated: number
  contactsExisting: number
  dealsCreated: number
  /** Rows that were not imported, with the reason (invalid, duplicate in file, or an error while writing). */
  skipped: Array<{ line: number; message: string }>
}

/** Parses plain amounts such as "R$ 1.234,56", "1234.56" or "1,234.56"; anything else is reported, never guessed. */
export function parseValueCents(raw: string | undefined): number | undefined | 'invalid' {
  if (!raw?.trim()) return undefined
  const s = raw.replace(/R\$|\s/g, '')
  const m = s.match(/^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?$/) ?? s.match(/^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/)
  if (!m) return 'invalid'
  return Number(m[1]!.replace(/[.,]/g, '')) * 100 + Number((m[2] ?? '').padEnd(2, '0'))
}

/**
 * Two-step import, so people can check before anything is written.
 * `preview` and `run` share one row classifier, so the statuses shown in the
 * preview are exactly what `run` does (unless the CRM changes in between).
 */
export class ContactImporter {
  constructor(
    private readonly crm: Crm,
    private readonly options: { mapper?: ColumnMapper; defaultSource?: string } = {}
  ) {}

  async preview(csv: string, mapping?: ColumnMapping): Promise<ImportPreview> {
    return (await this.classify(csv, mapping)).preview
  }

  async run(csv: string, options: { mapping?: ColumnMapping; createDeals?: { pipelineId: string; ownerId?: string } } = {}): Promise<ImportReport> {
    const { preview, records } = await this.classify(csv, options.mapping)
    const report: ImportReport = { ...preview, contactsCreated: 0, contactsExisting: 0, dealsCreated: 0, skipped: [] }

    for (const [i, row] of preview.rows.entries()) {
      const record = records[i]!
      if (row.status === 'invalid') {
        report.skipped.push({ line: row.line, message: row.problem! })
        continue
      }
      if (row.status === 'duplicate_in_file') {
        report.skipped.push({ line: row.line, message: 'same email or phone as an earlier row' })
        continue
      }
      try {
        const { contact, created } = await this.crm.upsertContact({
          name: row.name!,
          email: row.email,
          phone: row.phone,
          company: record.company,
          source: record.source || this.options.defaultSource,
          tags: (record.tags ?? '').split(/[;,|]/).map(t => t.trim()).filter(Boolean)
        })
        if (created) report.contactsCreated++
        else report.contactsExisting++

        if (options.createDeals) {
          await this.createDeal(contact, record, row, options.createDeals)
          report.dealsCreated++
        }
      } catch (err) {
        report.skipped.push({ line: row.line, message: (err as Error).message })
      }
    }
    return report
  }

  private async createDeal(contact: Contact, record: Record<string, string | undefined>, row: ImportRow, target: { pipelineId: string; ownerId?: string }) {
    const deal = await this.crm.createDeal({
      pipelineId: target.pipelineId,
      ownerId: target.ownerId,
      contactId: contact.id,
      title: record.dealTitle?.trim() || contact.name,
      valueCents: row.valueCents ?? 0
    })
    const notes = record.notes?.trim()
    if (notes) await this.crm.addNote(deal.id, notes)
  }

  private async classify(csv: string, provided?: ColumnMapping) {
    const parsed = parseCsv(csv)
    const resolved = provided
      ? { mapping: validateMapping(parsed.headers, provided), source: 'provided' as const, mapperError: undefined }
      : await resolveMapping(parsed.headers, parsed.rows, this.options.mapper)
    const { mapping } = resolved

    const seen = new Set<string>()
    const rows: ImportRow[] = []
    const records: Array<Record<string, string | undefined>> = []
    for (const [i, raw] of parsed.rows.entries()) {
      const record = Object.fromEntries(Object.entries(mapping).map(([field, column]) => [field, raw[column!]])) as Record<string, string | undefined>
      records.push(record)
      const line = parsed.rowNumbers[i]!
      const name = record.name?.trim() || undefined
      const email = normalizeEmail(record.email)
      const phone = normalizePhone(record.phone)
      const value = parseValueCents(record.dealValue)
      const base = { line, name, email, phone }

      if (!name) rows.push({ ...base, status: 'invalid', problem: 'missing name' })
      else if (!email && !phone) rows.push({ ...base, status: 'invalid', problem: 'needs a valid email or phone' })
      else if (value === 'invalid') rows.push({ ...base, status: 'invalid', problem: `unreadable value "${record.dealValue}"` })
      else {
        const keys = [email && `e:${email}`, phone && `p:${phone}`].filter(Boolean) as string[]
        if (keys.some(k => seen.has(k))) rows.push({ ...base, valueCents: value, status: 'duplicate_in_file' })
        else {
          keys.forEach(k => seen.add(k))
          const existing = await this.crm.findExistingContact({ email, phone })
          rows.push({ ...base, valueCents: value, status: existing ? 'existing' : 'new' })
        }
      }
    }
    return {
      preview: { headers: parsed.headers, mapping, mappingSource: resolved.source, mapperError: resolved.mapperError, rows } satisfies ImportPreview,
      records
    }
  }
}
