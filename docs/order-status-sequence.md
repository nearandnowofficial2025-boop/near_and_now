# Order status sequence

The one sequence every app and the backend follow. Source of truth:
`customer_orders.status`. Last checked against the code on 2026-12-02.

| # | Status | What it means | Who moves it here | Customer can cancel? |
|---|--------|---------------|-------------------|----------------------|
| 1 | `pending_at_store` | Placed. Nearby stores have been offered it. | Customer (checkout) | Yes |
| 2 | `store_accepted` | A store took some items; the rest are still being placed with other stores. Often lasts under a second. | Shopkeeper accepts | Yes |
| 3 | `ready_for_pickup` | Every item has a store. Waiting for a rider; nearby riders are offered it, and offered again every minute until one accepts. | System, as soon as all items are accepted | Yes |
| 4 | `delivery_partner_assigned` | A rider has the order and is heading to the store. | Rider accepts the offer, or an admin assigns a rider | No |
| 5 | `picking_up` | Multi-store orders only: the rider has collected from some stores, not all. | Rider enters a store's pickup code | No |
| 6 | `order_picked_up` | The rider has everything and is on the way to the customer. | Rider enters the last store's pickup code | No |
| 7 | `order_delivered` | Handed to the customer. | Rider, after the customer's delivery OTP is verified | No |
| – | `order_cancelled` | Cancelled and refunded. | Customer (steps 1–3), admin (any step before delivered), or the system (online payment not completed in 15 minutes, or no store can supply it) | – |

## Rules

- **Cancellation.** The customer can cancel until a rider is assigned
  (steps 1–3). After that only an admin can, from KeepCheck or the panel.
  Cancelling refunds whatever was paid.
- **Handover at the shop.** Each store on an order has a 4-digit pickup code,
  shown in the shopkeeper app, which the rider enters. The server refuses
  "picked up" without every store's code only when the backend environment
  variable `REQUIRE_PICKUP_CODE=true` is set. It is off by default because a
  rider app build with no code screen would be unable to pick up at all.
- **Handover to the customer.** The customer has a 4-digit delivery OTP. The
  order cannot be marked delivered until the rider enters it.
- **Rider stages need a rider.** An order cannot be put into steps 4–6 by hand
  unless a rider is assigned to it.

## How long each wait can last

- **Stores answering (step 1).** Every nearby store is offered the order at
  once. A store that accepts everything gets it immediately. If stores accept
  only parts of it, the order waits until every store has answered or 2
  minutes have passed (it was 5), then each item goes to the first store that
  accepted it. A store that has not answered by then loses the order.
- **Waiting for a rider (step 3).** Riders within 10 km of the store who are
  online and have sent a location in the last 5 minutes are offered the
  order, and it is offered again about once a minute until one accepts.

## Statuses that exist but are not part of the live flow

- `preparing_order`: nothing sets it today. Stores have no "packed" button;
  an order goes from accepted straight to ready for pickup.
- `in_transit`: nothing sets it today. If an admin sets it, it is treated the
  same as `order_picked_up`.
