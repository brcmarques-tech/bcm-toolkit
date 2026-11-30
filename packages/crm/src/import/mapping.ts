/** Fields an import can fill. */
export const IMPORT_FIELDS = ['name', 'email', 'phone', 'company', 'source', 'tags', 'dealTitle', 'dealValue', 'notes'] as const
export type ImportField = (typeof IMPORT_FIELDS)[number]

/** Spreadsheet column → field. Columns left out are ignored. */
export type ColumnMapping = Partial<Record<ImportField, string>>

const SYNONYMS: Record<ImportField, string[]> = {
  name: ['nome', 'name', 'nome completo', 'full name', 'cliente', 'contato', 'contact', 'lead', 'responsavel'],
  email: ['email', 'e mail', 'mail', 'correio eletronico'],
  phone: ['telefone', 'phone', 'celular', 'whatsapp', 'whats', 'fone', 'mobile', 'tel', 'contato telefonico'],
  company: ['empresa', 'company', 'organizacao', 'organization', 'razao social', 'negocio', 'loja'],
  source: ['origem', 'source', 'canal', 'fonte', 'campanha', 'utm source'],
  tags: ['tags', 'etiquetas', 'marcadores', 'labels', 'segmento'],
  dealTitle: ['oportunidade', 'deal', 'negociacao', 'titulo', 'title', 'interesse', 'produto', 'plano'],
  dealValue: ['valor', 'value', 'amount', 'preco', 'price', 'ticket', 'valor estimado'],
  notes: ['observacoes', 'observacao', 'obs', 'notas', 'notes', 'comentarios', 'comments', 'anotacoes']
}

export function normalizeHeader(header: string): string {
  return header
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/**
 * Deterministic first guess: exact synonym matches win, then headers that
 * contain a synonym as a word. Each column is used at most once.
 */
export function suggestMapping(headers: string[]): ColumnMapping {
  const normalized = headers.map(h => ({ raw: h, norm: normalizeHeader(h) }))
  const used = new Set<string>()
  const mapping: ColumnMapping = {}

  for (const pass of ['exact', 'contains'] as const) {
    for (const field of IMPORT_FIELDS) {
      if (mapping[field]) continue
      const hit = normalized.find(
        h =>
          !used.has(h.raw) &&
          SYNONYMS[field].some(s => (pass === 'exact' ? h.norm === s : ` ${h.norm} `.includes(` ${s} `)))
      )
      if (hit) {
        mapping[field] = hit.raw
        used.add(hit.raw)
      }
    }
  }
  return mapping
}

/**
 * Plug-in point for smarter mapping (an LLM, a saved per-customer template…).
 * Receives the headers and a few sample rows; returns a mapping. Whatever it
 * returns is validated: unknown fields and columns are dropped.
 */
export type ColumnMapper = (input: { headers: string[]; sample: Array<Record<string, string>> }) => Promise<ColumnMapping>

export type MappingSource = 'heuristic' | 'mapper' | 'mixed' | 'provided'

export interface ResolvedMapping {
  mapping: ColumnMapping
  source: MappingSource
  /** Set when the mapper failed and the heuristic was used instead. */
  mapperError?: Error
}

/** Keeps only known fields pointing at existing columns, each column used once. */
export function validateMapping(headers: string[], mapping: ColumnMapping): ColumnMapping {
  const valid: ColumnMapping = {}
  const used = new Set<string>()
  for (const field of IMPORT_FIELDS) {
    const column = mapping[field]
    if (column && headers.includes(column) && !used.has(column)) {
      valid[field] = column
      used.add(column)
    }
  }
  return valid
}

/** Uses the mapper when given, filling gaps with the deterministic suggestion. */
export async function resolveMapping(headers: string[], sample: Array<Record<string, string>>, mapper?: ColumnMapper): Promise<ResolvedMapping> {
  const heuristic = suggestMapping(headers)
  if (!mapper) return { mapping: heuristic, source: 'heuristic' }

  let suggested: ColumnMapping = {}
  try {
    suggested = await mapper({ headers, sample: sample.slice(0, 5) })
  } catch (err) {
    return { mapping: heuristic, source: 'heuristic', mapperError: err instanceof Error ? err : new Error(String(err)) }
  }

  const valid = validateMapping(headers, suggested)
  const used = new Set(Object.values(valid))
  let filled = false
  for (const field of IMPORT_FIELDS) {
    const column = heuristic[field]
    if (!valid[field] && column && !used.has(column)) {
      valid[field] = column
      used.add(column)
      filled = true
    }
  }
  return { mapping: valid, source: filled ? 'mixed' : 'mapper' }
}
