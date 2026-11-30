import { describe, expect, it } from 'vitest'

import { availableSlots, fromWallClock, isBookable, openStatus, toWallClock, validateHours, type OpeningHours } from '../src/index.js'

const SP = 'America/Sao_Paulo'
const clinic: OpeningHours = {
  timeZone: SP,
  weekly: {
    1: [{ start: '08:00', end: '12:00' }, { start: '13:00', end: '18:00' }],
    2: [{ start: '08:00', end: '18:00' }],
    3: [{ start: '08:00', end: '18:00' }],
    4: [{ start: '08:00', end: '18:00' }],
    5: [{ start: '08:00', end: '18:00' }],
    6: [{ start: '09:00', end: '13:00' }]
  },
  exceptions: { '2026-12-25': [], '2026-12-24': [{ start: '08:00', end: '12:00' }] }
}
const at = (iso: string) => new Date(iso)
const hhmm = (d: Date) => toWallClock(d, SP).minutes
const fmt = (d: Date) => `${String(Math.floor(hhmm(d) / 60)).padStart(2, '0')}:${String(hhmm(d) % 60).padStart(2, '0')}`

describe('time zones', () => {
  it('converts wall clock and instants both ways (São Paulo is UTC-3)', () => {
    expect(fromWallClock('2026-12-01', 9 * 60, SP).toISOString()).toBe('2026-12-01T12:00:00.000Z')
    expect(toWallClock(at('2026-12-01T02:30:00Z'), SP)).toEqual({ date: '2026-11-30', minutes: 23 * 60 + 30, weekday: 1 })
  })

  it('handles daylight saving where it exists', () => {
    const NY = 'America/New_York'
    expect(fromWallClock('2026-07-01', 9 * 60, NY).toISOString()).toBe('2026-07-01T13:00:00.000Z') // EDT
    expect(fromWallClock('2026-12-01', 9 * 60, NY).toISOString()).toBe('2026-12-01T14:00:00.000Z') // EST
    // 2026-03-08 02:30 does not exist in New York: shifted forward by the gap
    expect(toWallClock(fromWallClock('2026-03-08', 150, NY), NY).minutes).toBe(210)
  })
})

describe('openStatus', () => {
  it('says when it closes, including across the lunch break', () => {
    expect(openStatus(clinic, at('2026-11-30T14:00:00Z'))).toEqual({ open: true, closesAt: at('2026-11-30T15:00:00Z') }) // Mon 11:00 → 12:00
    expect(openStatus(clinic, at('2026-11-30T15:30:00Z'))).toEqual({ open: false, opensAt: at('2026-11-30T16:00:00Z') }) // lunch → 13:00
  })

  it('finds the next opening across nights, Sundays and holidays', () => {
    expect(openStatus(clinic, at('2026-12-05T17:00:00Z'))).toEqual({ open: false, opensAt: at('2026-12-07T11:00:00Z') }) // Sat 14:00 → Mon 08:00
    expect(openStatus(clinic, at('2026-12-24T16:00:00Z'))).toEqual({ open: false, opensAt: at('2026-12-26T12:00:00Z') }) // Christmas Eve afternoon → Sat 26 09:00
  })

  it('treats 24:00 followed by 00:00 as one continuous opening', () => {
    const bar: OpeningHours = { timeZone: SP, weekly: { 5: [{ start: '18:00', end: '24:00' }], 6: [{ start: '00:00', end: '02:00' }] } }
    expect(openStatus(bar, at('2026-12-05T02:00:00Z'))).toEqual({ open: true, closesAt: at('2026-12-05T05:00:00Z') }) // Fri 23:00 → Sat 02:00
  })

  it('validates hours', () => {
    expect(() => validateHours({ timeZone: 'Mars/Base', weekly: {} })).toThrow(/time zone/)
    expect(() => validateHours({ timeZone: SP, weekly: { 1: [{ start: '22:00', end: '02:00' }] } })).toThrow(/overnight/)
    expect(() => validateHours({ timeZone: SP, weekly: { 1: [{ start: '8:00', end: '12:00' }] } })).toThrow(/HH:MM/)
  })
})

describe('availableSlots', () => {
  it('lists slots that fit inside opening intervals', () => {
    const slots = availableSlots({ hours: clinic, date: '2026-11-30', durationMinutes: 50, stepMinutes: 60 })
    expect(slots.map(s => fmt(s.start))).toEqual(['08:00', '09:00', '10:00', '11:00', '13:00', '14:00', '15:00', '16:00', '17:00'])
    expect(availableSlots({ hours: clinic, date: '2026-12-25', durationMinutes: 30 })).toEqual([])
    expect(availableSlots({ hours: clinic, date: '2026-12-06', durationMinutes: 30 })).toEqual([]) // Sunday
  })

  it('skips booked times, widened by the buffer, and respects notice', () => {
    const busy = [{ start: at('2026-12-01T13:00:00Z'), end: at('2026-12-01T14:00:00Z') }] // Tue 10:00–11:00 local
    const slots = availableSlots({ hours: clinic, date: '2026-12-01', durationMinutes: 60, stepMinutes: 30, bufferMinutes: 15, busy, notBefore: at('2026-12-01T11:30:00Z') })
    expect(slots.map(s => fmt(s.start)).slice(0, 4)).toEqual(['08:30', '11:30', '12:00', '12:30'])
  })

  it('allows parallel bookings up to the capacity', () => {
    const busy = [{ start: at('2026-12-01T11:00:00Z'), end: at('2026-12-01T12:00:00Z') }] // 08:00–09:00
    const slots = availableSlots({ hours: clinic, date: '2026-12-01', durationMinutes: 60, busy, capacity: 2 })
    expect(slots[0]).toMatchObject({ remaining: 1 })
    expect(availableSlots({ hours: clinic, date: '2026-12-01', durationMinutes: 60, busy })[0]!.start).toEqual(at('2026-12-01T12:00:00Z'))
  })

  it('re-checks a requested booking before it is saved', () => {
    const q = { hours: clinic, date: '2026-11-30', busy: [{ start: at('2026-11-30T12:00:00Z'), end: at('2026-11-30T13:00:00Z') }] }
    expect(isBookable({ ...q, start: at('2026-11-30T13:00:00Z'), end: at('2026-11-30T14:00:00Z') })).toBe(true) // 10:00–11:00
    expect(isBookable({ ...q, start: at('2026-11-30T12:30:00Z'), end: at('2026-11-30T13:30:00Z') })).toBe(false) // overlaps
    expect(isBookable({ ...q, start: at('2026-11-30T14:30:00Z'), end: at('2026-11-30T15:30:00Z') })).toBe(false) // runs into lunch
  })

  it('keeps slots inside opening hours on a daylight-saving day', () => {
    const ny: OpeningHours = { timeZone: 'America/New_York', weekly: { 0: [{ start: '01:00', end: '05:00' }] } }
    const slots = availableSlots({ hours: ny, date: '2026-03-08', durationMinutes: 60 })
    // 02:00–03:00 does not exist that night
    expect(slots.map(s => toWallClock(s.start, 'America/New_York').minutes / 60)).toEqual([1, 3, 4])
    expect(slots.every(s => s.end.getTime() - s.start.getTime() === 3_600_000)).toBe(true)
  })
})
