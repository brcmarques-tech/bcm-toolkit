import { addDays, assertTimeZone, fromWallClock, toWallClock, weekdayOf } from './zone.js'

/** "08:00"–"12:00". `end` may be "24:00". Overnight ranges are written as two ranges. */
export interface TimeRange {
  start: string
  end: string
}

export interface OpeningHours {
  /** IANA zone of the place, e.g. "America/Sao_Paulo". */
  timeZone: string
  /** Index 0 = Sunday … 6 = Saturday. Missing or empty = closed. */
  weekly: Partial<Record<0 | 1 | 2 | 3 | 4 | 5 | 6, TimeRange[]>>
  /** Date-specific hours (YYYY-MM-DD) replacing the weekly ones; [] = closed (holiday). */
  exceptions?: Record<string, TimeRange[]>
}

export function parseTime(t: string): number {
  const m = /^([01]\d|2[0-4]):([0-5]\d)$/.exec(t)
  if (!m || (m[1] === '24' && m[2] !== '00')) throw new RangeError(`invalid time "${t}" (use HH:MM, 00:00–24:00)`)
  return Number(m[1]) * 60 + Number(m[2])
}

/** Validates and returns ranges as sorted minute intervals; overlapping ranges are merged. */
export function toIntervals(ranges: TimeRange[]): Array<[number, number]> {
  const list = ranges.map(r => {
    const s = parseTime(r.start)
    const e = parseTime(r.end)
    if (e <= s) throw new RangeError(`range ${r.start}–${r.end} ends before it starts (split overnight ranges in two)`)
    return [s, e] as [number, number]
  })
  list.sort((a, b) => a[0] - b[0])
  const merged: Array<[number, number]> = []
  for (const [s, e] of list) {
    const last = merged[merged.length - 1]
    if (last && s <= last[1]) last[1] = Math.max(last[1], e)
    else merged.push([s, e])
  }
  return merged
}

export function validateHours(hours: OpeningHours): OpeningHours {
  assertTimeZone(hours.timeZone)
  for (const ranges of Object.values(hours.weekly)) toIntervals(ranges ?? [])
  for (const [date, ranges] of Object.entries(hours.exceptions ?? {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new RangeError(`invalid exception date "${date}"`)
    toIntervals(ranges)
  }
  return hours
}

/** Opening intervals (minutes since local midnight) for one local date. */
export function intervalsOn(hours: OpeningHours, date: string): Array<[number, number]> {
  const ranges = hours.exceptions?.[date] ?? hours.weekly[weekdayOf(date) as 0] ?? []
  return toIntervals(ranges)
}

export type OpenStatus = { open: true; closesAt: Date } | { open: false; opensAt?: Date }

/** Is the place open at `at`? With when it closes, or when it opens next (looking up to 14 days ahead). */
export function openStatus(hours: OpeningHours, at: Date): OpenStatus {
  validateHours(hours)
  const local = toWallClock(at, hours.timeZone)
  for (const [s, e] of intervalsOn(hours, local.date)) {
    if (local.minutes >= s && local.minutes < e) {
      // A range ending at 24:00 that continues at 00:00 the next day is one opening.
      const nextDay = addDays(local.date, 1)
      const continues = e === 1440 && intervalsOn(hours, nextDay)[0]?.[0] === 0
      const closeMinutes = continues ? 1440 + intervalsOn(hours, nextDay)[0]![1] : e
      return { open: true, closesAt: closeMinutes > 1440 ? fromWallClock(nextDay, closeMinutes - 1440, hours.timeZone) : fromWallClock(local.date, closeMinutes, hours.timeZone) }
    }
  }
  for (let d = 0; d <= 14; d++) {
    const date = addDays(local.date, d)
    const next = intervalsOn(hours, date).find(([s]) => d > 0 || s > local.minutes)
    if (next) return { open: false, opensAt: fromWallClock(date, next[0], hours.timeZone) }
  }
  return { open: false }
}
