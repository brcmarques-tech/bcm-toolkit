# @bcm/delivery

The math every delivery app, marketplace or on-site service needs, in one tested place:

- **Distances.** Great-circle (Haversine) distance and a configurable road factor (default 1.3) to approximate driving distance without a routing API on every quote.
- **Nearest points.** The closest stores, drivers or professionals within a radius, plus a bounding box for a cheap indexed SQL prefilter before the exact check.
- **ETA ranges** by vehicle ("25–35 min"), with preparation time and rounding.
- **Delivery fees from rules, in integer cents.** Base price, price per km after included km, distance bands, free delivery above a subtotal or always, minimum order, maximum distance, rounding, and minimum and maximum fee. Every quote returns a `breakdown` that explains the price, and refusals are typed (`below_minimum_order` with the missing amount, `out_of_range`).
- **Brazilian addresses.**
  - CEP lookup via ViaCEP, telling "not found" apart from "invalid".
  - Geocoding via Nominatim that drops detail step by step (number → street → district → city) and reports the precision it reached.
  - Nominatim's usage policy is enforced: an identifying User-Agent is required, and requests are limited to one per second.

No dependencies.

```ts
import { estimatedRoadKm, estimateEta, quoteDeliveryFee, lookupCep, nominatimGeocoder } from '@bcm/delivery'

const km = estimatedRoadKm(store, customer)
const quote = quoteDeliveryFee({
  subtotalCents: cart.totalCents,
  distanceKm: km,
  rules: { baseCents: 500, perKmCents: 150, includedKm: 2, freeAboveCents: 10_000, minimumOrderCents: 2_000, maxDistanceKm: 10, roundUpToCents: 50 }
})
if (!quote.ok && quote.reason === 'below_minimum_order') show(`Faltam R$ ${quote.missingCents / 100} para o pedido mínimo`)
if (quote.ok) show(quote.feeCents, quote.breakdown)            // ['base: R$ 5,00', '3.1 km × R$ 1,50 (first 2 km included): R$ 4,65', 'rounded up to R$ 10,00']

estimateEta({ distanceKm: km, vehicle: 'motorcycle', preparationMinutes: 15 })   // { minMinutes: 25, maxMinutes: 35 }

const address = await lookupCep('01001-000')
const point = await nominatimGeocoder({ userAgent: 'my-app/1.0 (contact@my-app.com)' })({ ...address, number: '100' })
```

Tests (`yarn test`) cover known distances, nearest-point search, the bounding box containing its radius, ETA rounding, every fee rule and refusal, a sweep that checks fees never come out in fractional cents, ViaCEP's response shapes, the geocoder's fallback order and User-Agent, and the request throttle. HTTP is stubbed; no external service is called.

## License

MIT
