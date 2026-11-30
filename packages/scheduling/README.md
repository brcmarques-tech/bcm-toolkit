# @bcm/scheduling

Opening hours and appointment slots for clinics, salons, studios, restaurants and stores, with real time zones.

- **Weekly hours** with several ranges per day (lunch breaks), plus **date exceptions** for holidays (closed) or special hours. Overlapping ranges are merged; invalid times are rejected.
- **Open now?** `openStatus` returns when the place closes, or when it opens next, looking past nights, weekends and holidays. A range ending at `24:00` that continues at `00:00` counts as one opening (bars, 24-hour services).
- **Free slots** for a day:
  - duration and step;
  - a buffer around existing bookings (cleaning, travel);
  - minimum notice;
  - capacity for parallel bookings (rooms, professionals), with the remaining spots per slot;
  - slots always fit inside opening intervals, never across a lunch break.
- **Booking re-check.** `isBookable` confirms a requested time is still valid right before you save it.
- **Real time zones.** Times are computed in the place's IANA zone (`America/Sao_Paulo`) with `Intl` alone. On daylight-saving days, a start time that doesn't exist is not offered, and a slot is never shifted outside opening hours. Brazil has no DST today, but customers abroad and future rule changes are covered.

No dependencies.

```ts
import { openStatus, availableSlots, isBookable } from '@bcm/scheduling'

const hours = {
  timeZone: 'America/Sao_Paulo',
  weekly: { 1: [{ start: '08:00', end: '12:00' }, { start: '13:00', end: '18:00' }], 6: [{ start: '09:00', end: '13:00' }] },
  exceptions: { '2026-12-25': [], '2026-12-24': [{ start: '08:00', end: '12:00' }] }
}

openStatus(hours, new Date())        // { open: true, closesAt } | { open: false, opensAt }

const slots = availableSlots({
  hours, date: '2026-12-07', durationMinutes: 50, stepMinutes: 60, bufferMinutes: 10,
  busy: existingAppointments, capacity: 2, notBefore: new Date(Date.now() + 2 * 3600_000)
})                                    // [{ start, end, remaining }]

if (!isBookable({ hours, date, busy: freshAppointments, start, end })) throw new Error('Horário acabou de ser ocupado')
```

Save the booking in the same transaction as the `isBookable` check (or with an exclusion constraint on the time range), so two people can't book the last spot at once.

Tests (`yarn test`) cover zone conversions, including New York's spring-forward gap; open and next-opening status across lunch, weekends, a holiday and a midnight-spanning opening; validation; slots with buffers, notice and capacity; booking re-checks; and slots on a daylight-saving day.

## License

MIT
