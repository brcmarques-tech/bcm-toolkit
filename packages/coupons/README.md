# @bcm/coupons

Coupons for stores and marketplaces, with exact cents and limits that hold under load.

- **Discounts.** A percentage (optionally capped), a fixed amount, or free delivery. The discount never exceeds what it applies to.
- **Rules.**
  - Active flag and a validity window.
  - Total and per-customer redemption limits.
  - Minimum subtotal and first-order-only.
  - Restriction to stores, products or categories; the percentage then applies to eligible items only.
- **Discount per cart line**, split exactly with largest remainder, so invoices and partial refunds add up to the cent.
- **Race-free limits.** The classic bug is checking `uses < max` and incrementing later: two simultaneous checkouts both pass. Here a redemption is **reserved** atomically when the coupon is applied, **confirmed** when the order is paid and **released** when it is cancelled. Unpaid reservations expire on their own (`holdMs`), so abandoned carts don't burn the coupon. Re-pricing the same order is idempotent.
- **Customer-facing messages in pt-BR** for every refusal (`expired`, `limit_reached`, `below_minimum`…), plus a typed `reason` for code.
- **Code generation** for campaigns: crypto-random, without ambiguous characters (no 0/O, 1/I).

No dependencies.

```ts
import { CouponService, InMemoryRedemptionStore } from '@bcm/coupons'

const coupons = new CouponService({ store: new InMemoryRedemptionStore([coupon]), holdMs: 30 * 60_000 })

const preview = await coupons.preview('bemvindo10', cart, { customerId })      // while typing: nothing reserved
const applied = await coupons.apply(orderId, 'bemvindo10', cart, { customerId, isFirstOrder })
if (!applied.ok) return showError(applied.message)                             // "Pedido mínimo de R$ 50,00 para este cupom."
order.discountCents = applied.discountCents                                     // + applied.perLine for each item

await coupons.confirm(orderId)   // payment approved
await coupons.release(orderId)   // order cancelled / payment failed
```

On a database, implement `RedemptionStore.reserve` as one transaction (or a conditional insert) that counts live redemptions and inserts the reservation together, and count a reservation as live only while it is confirmed or still within its hold time.

Tests (`yarn test`) cover every discount type and rule, line allocation, all nine refusal reasons, validation, code generation, two simultaneous checkouts competing for the last redemption, idempotent re-application, release, reservation expiry, and per-customer limits.

## License

MIT
