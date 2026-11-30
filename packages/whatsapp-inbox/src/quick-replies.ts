/**
 * Canned answers agents insert with a shortcut ("/ola") and variables
 * ("Olá {{nome}}, aqui é {{atendente}}"). A missing variable is an error,
 * never an empty gap in front of a customer.
 */
export interface QuickReply {
  shortcut: string
  text: string
}

export class MissingVariableError extends Error {
  constructor(readonly variables: string[]) {
    super(`missing value for ${variables.map(v => `{{${v}}}`).join(', ')}`)
    this.name = 'MissingVariableError'
  }
}

const VAR = /\{\{\s*([\p{L}\p{N}_]+)\s*\}\}/gu

export function variablesOf(text: string): string[] {
  return [...new Set([...text.matchAll(VAR)].map(m => m[1]!))]
}

export function renderQuickReply(text: string, values: Record<string, string | undefined>): string {
  const missing = variablesOf(text).filter(v => !values[v]?.trim())
  if (missing.length) throw new MissingVariableError(missing)
  return text.replace(VAR, (_, name: string) => values[name]!.trim())
}

/** Shortcut lookup for the composer: exact match first, then prefix matches for autocomplete. */
export function findQuickReplies(replies: QuickReply[], typed: string): QuickReply[] {
  const q = typed.trim().toLowerCase().replace(/^\/?/, '/')
  const norm = (s: string) => s.toLowerCase().replace(/^\/?/, '/')
  const exact = replies.filter(r => norm(r.shortcut) === q)
  const prefix = replies.filter(r => norm(r.shortcut) !== q && norm(r.shortcut).startsWith(q))
  return [...exact, ...prefix.sort((a, b) => a.shortcut.localeCompare(b.shortcut))]
}
