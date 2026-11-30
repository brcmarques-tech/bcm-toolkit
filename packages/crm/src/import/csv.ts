/**
 * RFC 4180 CSV parser that copes with what spreadsheets actually export:
 * a UTF-8 BOM, ";" as separator (Excel in pt-BR), quoted fields with
 * separators, quotes and line breaks inside, CRLF or LF line endings, and
 * trailing empty lines.
 */
export interface ParsedCsv {
  headers: string[]
  rows: Array<Record<string, string>>
  /** Row number of each entry of `rows` as a spreadsheet app shows it (header = 1, blank rows counted). */
  rowNumbers: number[]
  delimiter: string
}

export function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? ''
  const counts = [';', ',', '\t'].map(d => ({ d, n: countOutsideQuotes(firstLine, d) }))
  counts.sort((a, b) => b.n - a.n)
  return counts[0]!.n > 0 ? counts[0]!.d : ','
}

function countOutsideQuotes(line: string, ch: string): number {
  let inQuotes = false
  let n = 0
  for (const c of line) {
    if (c === '"') inQuotes = !inQuotes
    else if (c === ch && !inQuotes) n++
  }
  return n
}

export function parseCsv(input: string, delimiter?: string): ParsedCsv {
  const text = input.replace(/^﻿/, '')
  const sep = delimiter ?? detectDelimiter(text)
  const records: string[][] = []
  let field = ''
  let record: string[] = []
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"'
        i++
      } else if (c === '"') {
        inQuotes = false
      } else {
        field += c
      }
      continue
    }
    if (c === '"' && field === '') inQuotes = true
    else if (c === sep) {
      record.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      record.push(field)
      records.push(record)
      record = []
      field = ''
    } else field += c
  }
  if (inQuotes) throw new RangeError('CSV has an unterminated quoted field')
  if (field !== '' || record.length) {
    record.push(field)
    records.push(record)
  }

  const nonEmpty = records.map((r, i) => ({ r, n: i + 1 })).filter(({ r }) => r.some(v => v.trim() !== ''))
  const [header, ...body] = nonEmpty
  if (!header) return { headers: [], rows: [], rowNumbers: [], delimiter: sep }
  const headerRow = header.r

  // Blank or repeated headers get a suffix so no column silently overwrites another.
  const seen = new Map<string, number>()
  const headers = headerRow.map((h, i) => {
    const base = h.trim() || `column_${i + 1}`
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    return n === 1 ? base : `${base}_${n}`
  })
  const rows = body.map(({ r }) => Object.fromEntries(headers.map((h, i) => [h, (r[i] ?? '').trim()])))
  return { headers, rows, rowNumbers: body.map(b => b.n), delimiter: sep }
}
