/**
 * Which screens a video belongs to, written as route patterns:
 *
 *   /finance/accounts      exact
 *   /customers/:id         any value in that segment
 *   /finance/*             exactly one more segment
 *   /finance/**            the section and everything below it
 *   **                     every screen
 *
 * Query strings, fragments and trailing slashes are ignored, and matching
 * is case-insensitive.
 */
export function normalizeRoute(route: string): string[] {
  const path = route.split(/[?#]/, 1)[0] ?? ''
  return path.toLowerCase().split('/').filter(Boolean)
}

export function validatePattern(pattern: string): string {
  const segments = normalizeRoute(pattern)
  const deep = segments.indexOf('**')
  if (deep !== -1 && deep !== segments.length - 1) throw new RangeError(`"**" must be the last segment: ${pattern}`)
  if (segments.some(s => /[*]/.test(s) && s !== '*' && s !== '**')) throw new RangeError(`wildcards must be whole segments: ${pattern}`)
  return '/' + segments.join('/')
}

/**
 * Returns a specificity score when `pattern` matches `route`, or undefined.
 * Higher is more specific: literal segments beat parameters, which beat
 * wildcards, so the video made for this exact screen comes first.
 */
export function matchRoute(pattern: string, route: string): number | undefined {
  const p = normalizeRoute(pattern)
  const r = normalizeRoute(route)
  let score = 0
  for (let i = 0; i < p.length; i++) {
    const seg = p[i]!
    if (seg === '**') return score + 1
    const actual = r[i]
    if (actual === undefined) return undefined
    if (seg === '*') score += 2
    else if (seg.startsWith(':')) score += 3
    else if (seg === actual) score += 4
    else return undefined
  }
  return p.length === r.length ? score + 1000 : undefined
}
