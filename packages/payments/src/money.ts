/**
 * Money is always an integer number of cents. Floats never touch amounts:
 * 0.1 + 0.2 !== 0.3, and a one-cent mismatch is enough for a gateway to
 * reject a split.
 */
export type Cents = number

export function assertCents(value: number, label = 'amount'): Cents {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${label} must be an integer number of cents, got ${value}`)
  return value
}

/**
 * Parses "1234.56", "1.234,56", "R$ 10,00" or a number into cents without
 * going through floating point. A lone separator followed by exactly three
 * digits is read as a thousands separator ("1.234" → R$ 1.234,00), the
 * pt-BR convention. Malformed grouping and more than two decimals throw.
 */
export function toCents(input: string | number): Cents {
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) throw new RangeError(`invalid amount: ${input}`)
    return toCents(input.toFixed(2))
  }
  let s = input.replace(/R\$|\s/g, '')
  const negative = s.startsWith('-')
  if (negative) s = s.slice(1)

  const hasComma = s.includes(',')
  const hasDot = s.includes('.')
  let intPart: string
  let fracPart = ''
  if (hasComma && hasDot) {
    // Both present: whichever comes last is the decimal separator ("1.234,56" / "1,234.56").
    const sep = s.lastIndexOf(',') > s.lastIndexOf('.') ? ',' : '.'
    const at = s.lastIndexOf(sep)
    const grouped = s.slice(0, at)
    // The other separator may only group thousands: 1.234.567
    if (!/^[1-9]\d{0,2}([.,]\d{3})*$/.test(grouped) || grouped.includes(sep)) throw new RangeError(`invalid amount: "${input}"`)
    intPart = grouped.replace(/[.,]/g, '')
    fracPart = s.slice(at + 1)
  } else if (hasComma || hasDot) {
    const sep = hasComma ? ',' : '.'
    const groups = s.split(sep)
    const last = groups[groups.length - 1]!
    // One kind of separator: thousands if it repeats or is followed by exactly 3 digits ("1.234", "1,234,567").
    if (groups.length > 2 || last.length === 3) {
      if (!/^[1-9]\d{0,2}$/.test(groups[0]!) || groups.slice(1).some(g => !/^\d{3}$/.test(g))) {
        throw new RangeError(`invalid amount: "${input}"`)
      }
      intPart = groups.join('')
    } else {
      intPart = groups[0]!
      fracPart = last
    }
  } else {
    intPart = s
  }

  if (!/^\d+$/.test(intPart) || !/^\d{0,2}$/.test(fracPart)) throw new RangeError(`invalid amount: "${input}"`)
  const cents = Number(intPart) * 100 + Number(fracPart.padEnd(2, '0'))
  return assertCents(negative ? -cents : cents)
}

export function formatBRL(cents: Cents): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100)
}

/**
 * Splits `total` proportionally to `weights` so that the parts always add up
 * to exactly `total` (largest-remainder method: leftover cents go to the
 * parts with the biggest fractional share, ties to the earliest).
 */
export function allocate(total: Cents, weights: number[]): Cents[] {
  assertCents(total, 'total')
  if (!weights.length) throw new RangeError('weights must not be empty')
  if (weights.some(w => !(w >= 0))) throw new RangeError('weights must be non-negative numbers')
  const sum = weights.reduce((a, b) => a + b, 0)
  if (sum === 0) throw new RangeError('weights must not all be zero')

  const exact = weights.map(w => (total * w) / sum)
  const parts = exact.map(Math.floor)
  let leftover = total - parts.reduce((a, b) => a + b, 0)
  const order = exact
    .map((value, index) => ({ index, frac: value - Math.floor(value) }))
    .sort((a, b) => b.frac - a.frac || a.index - b.index)
  for (let i = 0; leftover > 0; i = (i + 1) % order.length, leftover--) parts[order[i]!.index]! += 1
  return parts
}

/**
 * Equal installments that add up to the total; the remainder goes to the
 * first installment, which is the usual convention for card statements.
 */
export function installments(total: Cents, count: number): Cents[] {
  assertCents(total, 'total')
  if (!Number.isInteger(count) || count < 1) throw new RangeError('count must be a positive integer')
  const base = Math.floor(total / count)
  const parts = Array<Cents>(count).fill(base)
  parts[0] = base + (total - base * count)
  return parts
}
