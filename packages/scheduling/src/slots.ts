import { intervalsOn, validateHours, type OpeningHours } from './hours.js'
import { fromWallClock, wallClockExists } from './zone.js'

export interface Busy {
  start: Date
  end: Date
}

export interface Slot {
  start: Date
  end: Date
  /** How many more bookings this slot can take (capacity minus overlapping bookings). */
  remaining: number
}

export interface SlotQuery {
  hours: OpeningHours
  /** Local date (YYYY-MM-DD) in the place's time zone. */
  date: string
  durationMinutes: number
  /** Distance between possible start times. Default = duration. */
  stepMinutes?: number
  /** Free time kept before and after every existing booking (cleaning, travel). */
  bufferMinutes?: number
  /** Bookings already taken. */
  busy?: Busy[]
  /** Parallel bookings allowed (rooms, professionals). Default 1. */
  capacity?: number
  /** Earliest bookable start, e.g. now + 2 h of notice. */
  notBefore?: Date
}

/**
 * Free appointment slots for one day. A slot must fit entirely inside an
 * opening interval and overlap fewer than `capacity` bookings (each widened
 * by the buffer). Times are computed in the place's time zone, so a
 * daylight-saving change can never shift a slot outside opening hours.
 */
export function availableSlots(q: SlotQuery): Slot[] {
  validateHours(q.hours)
  const duration = q.durationMinutes
  const step = q.stepMinutes ?? duration
  const buffer = q.bufferMinutes ?? 0
  const capacity = q.capacity ?? 1
  if (!(Number.isInteger(duration) && duration > 0)) throw new RangeError('durationMinutes must be a positive integer')
  if (!(Number.isInteger(step) && step > 0)) throw new RangeError('stepMinutes must be a positive integer')
  if (!(Number.isInteger(capacity) && capacity > 0)) throw new RangeError('capacity must be a positive integer')

  const busy = (q.busy ?? []).map(b => ({ start: b.start.getTime() - buffer * 60_000, end: b.end.getTime() + buffer * 60_000 }))
  const slots: Slot[] = []
  for (const [open, close] of intervalsOn(q.hours, q.date)) {
    for (let m = open; m + duration <= close; m += step) {
      // A start time skipped by a daylight-saving change is not offered.
      if (!wallClockExists(q.date, m, q.hours.timeZone)) continue
      const start = fromWallClock(q.date, m, q.hours.timeZone)
      const end = fromWallClock(q.date, m + duration, q.hours.timeZone)
      if (q.notBefore && start < q.notBefore) continue
      const overlapping = busy.filter(b => b.start < end.getTime() && b.end > start.getTime()).length
      if (overlapping < capacity) slots.push({ start, end, remaining: capacity - overlapping })
    }
  }
  return slots
}

/** True when [start, end) fits the opening hours and capacity: re-check this when saving a booking. */
export function isBookable(q: Omit<SlotQuery, 'durationMinutes' | 'stepMinutes'> & { start: Date; end: Date }): boolean {
  const minutes = Math.round((q.end.getTime() - q.start.getTime()) / 60_000)
  if (minutes <= 0) return false
  return availableSlots({ ...q, durationMinutes: minutes, stepMinutes: 1 }).some(s => s.start.getTime() === q.start.getTime())
}
