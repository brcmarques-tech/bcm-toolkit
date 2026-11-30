/** Normalisation used for storage and duplicate detection. */

export function normalizeEmail(value: string | undefined): string | undefined {
  const v = value?.trim().toLowerCase()
  return v && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : undefined
}

/**
 * Brazilian-friendly phone normalisation: digits only, with country code.
 * "(11) 91234-5678" → "5511912345678". Numbers that already carry a
 * country code (starting with "+") are kept as they are.
 */
export function normalizePhone(value: string | undefined, defaultCountryCode = '55'): string | undefined {
  if (!value) return undefined
  const international = value.trim().startsWith('+')
  let d = value.replace(/\D/g, '')
  if (!d) return undefined
  if (!international) {
    d = d.replace(/^0+/, '')
    if (d.length === 10 || d.length === 11) d = defaultCountryCode + d
  }
  return d.length >= 8 && d.length <= 15 ? d : undefined
}

/**
 * Tidies names typed in all caps or all lower case: "ANA DE SOUZA" → "Ana de Souza".
 * Mixed-case input is left as typed ("IBM Brasil", "McDonald") apart from extra spaces.
 */
export function normalizeName(value: string): string {
  const particles = new Set(['da', 'de', 'do', 'das', 'dos', 'e'])
  const collapsed = value.trim().replace(/\s+/g, ' ')
  const mixed = collapsed !== collapsed.toLocaleUpperCase('pt-BR') && collapsed !== collapsed.toLocaleLowerCase('pt-BR')
  if (mixed) return collapsed
  return collapsed
    .split(' ')
    .map((word, i) => {
      const lower = word.toLocaleLowerCase('pt-BR')
      if (i > 0 && particles.has(lower)) return lower
      return lower.charAt(0).toLocaleUpperCase('pt-BR') + lower.slice(1)
    })
    .join(' ')
}
