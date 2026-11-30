/**
 * Wall-clock ⇄ instant conversions for an IANA time zone using only
 * `Intl`, so daylight-saving changes are handled wherever they exist.
 */

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' })
    formatters.set(timeZone, f)
  }
  return f
}

export function assertTimeZone(timeZone: string): string {
  try {
    formatter(timeZone)
  } catch {
    throw new RangeError(`unknown time zone: ${timeZone}`)
  }
  return timeZone
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export interface WallClock {
  /** YYYY-MM-DD */
  date: string
  /** Minutes since local midnight. */
  minutes: number
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number
}

export function toWallClock(instant: Date, timeZone: string): WallClock {
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(instant).map(p => [p.type, p.value]))
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    weekday: WEEKDAYS.indexOf(parts.weekday!)
  }
}

function offsetMinutes(instant: Date, timeZone: string): number {
  const p = Object.fromEntries(formatter(timeZone).formatToParts(instant).map(x => [x.type, x.value]))
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second))
  return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / 60_000)
}

/**
 * The instant at which the local clock in `timeZone` reads `date` +
 * `minutes`. In a spring-forward gap the time doesn't exist; the result is
 * then shifted forward by the gap (as most calendars do).
 */
export function fromWallClock(date: string, minutes: number, timeZone: string): Date {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  const guess = Date.UTC(y, m - 1, d, 0, minutes)
  const c1 = guess - offsetMinutes(new Date(guess), timeZone) * 60_000
  const c2 = guess - offsetMinutes(new Date(c1), timeZone) * 60_000
  const wanted = (i: number) => {
    const w = toWallClock(new Date(i), timeZone)
    return w.date === addDays(date, Math.floor(minutes / 1440)) && w.minutes === minutes % 1440
  }
  if (wanted(c2)) return new Date(c2)
  if (wanted(c1)) return new Date(c1)
  // The local time falls in a spring-forward gap: move forward by the gap.
  return new Date(Math.max(c1, c2))
}

/** False when the local time doesn't exist (skipped by a daylight-saving change). */
export function wallClockExists(date: string, minutes: number, timeZone: string): boolean {
  const w = toWallClock(fromWallClock(date, minutes, timeZone), timeZone)
  return w.date === addDays(date, Math.floor(minutes / 1440)) && w.minutes === minutes % 1440
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}

export function weekdayOf(date: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}
