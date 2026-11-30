import { allocate, assertCents, type Cents } from './money.js'

/** One recipient's share of a charge, as sent to the gateway. */
export interface SplitShare {
  recipientId: string
  amountCents: Cents
  /** Responsible for chargebacks. Exactly one share should be liable. */
  liable: boolean
  /** Pays the gateway's processing fee. Exactly one share should. */
  chargesProcessingFee: boolean
  /** Absorbs rounding leftovers of the gateway's own fee calculations. */
  chargesRemainderFee: boolean
}

export type SplitRule =
  | { recipientId: string; fixedCents: Cents }
  | { recipientId: string; percent: number }

export interface SplitPlan {
  /** Recipient that keeps whatever the rules don't assign (typically the platform). */
  primaryRecipientId: string
  rules: SplitRule[]
}

/**
 * Turns business rules ("vendor gets 85%, courier gets R$ 7,00, platform
 * keeps the rest") into shares that add up to the total to the cent.
 * Fixed amounts come off the top, percentages are applied to the total and
 * rounded with largest-remainder, and the primary recipient keeps the rest
 * and carries fees and chargeback liability.
 */
export function buildSplit(totalCents: Cents, plan: SplitPlan): SplitShare[] {
  assertCents(totalCents, 'total')
  const shares = new Map<string, Cents>()
  const add = (id: string, cents: Cents) => shares.set(id, (shares.get(id) ?? 0) + cents)

  // Keep the output in rule order.
  for (const rule of plan.rules) if (!shares.has(rule.recipientId)) shares.set(rule.recipientId, 0)

  let fixedTotal = 0
  const percentRules: { recipientId: string; percent: number }[] = []
  for (const rule of plan.rules) {
    if ('fixedCents' in rule) {
      assertCents(rule.fixedCents, `fixed share of ${rule.recipientId}`)
      if (rule.fixedCents < 0) throw new RangeError('split amounts must not be negative')
      add(rule.recipientId, rule.fixedCents)
      fixedTotal += rule.fixedCents
    } else {
      if (!(rule.percent >= 0 && rule.percent <= 100)) throw new RangeError(`invalid percent for ${rule.recipientId}`)
      percentRules.push(rule)
    }
  }

  const percentSum = percentRules.reduce((s, r) => s + r.percent, 0)
  if (percentSum > 100) throw new RangeError('split percentages add up to more than 100%')
  if (percentRules.length) {
    // The primary recipient takes the unassigned percentage in the same allocation, so rounding is fair.
    const weights = [...percentRules.map(r => r.percent), 100 - percentSum]
    const parts = allocate(totalCents, weights)
    percentRules.forEach((r, i) => add(r.recipientId, parts[i]!))
  }

  const assigned = [...shares.entries()].filter(([id]) => id !== plan.primaryRecipientId).reduce((s, [, c]) => s + c, 0)
  const primaryCents = totalCents - assigned
  if (primaryCents < 0) {
    throw new RangeError(`split rules assign ${assigned} cents, more than the ${totalCents}-cent total`)
  }
  if (fixedTotal > totalCents) throw new RangeError('fixed split amounts exceed the total')

  const result: SplitShare[] = []
  for (const [recipientId, amountCents] of shares) {
    if (recipientId === plan.primaryRecipientId || amountCents === 0) continue
    result.push({ recipientId, amountCents, liable: false, chargesProcessingFee: false, chargesRemainderFee: false })
  }
  result.push({
    recipientId: plan.primaryRecipientId,
    amountCents: primaryCents,
    liable: true,
    chargesProcessingFee: true,
    chargesRemainderFee: true
  })
  return result
}
