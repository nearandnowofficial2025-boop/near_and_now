/**
 * Order stages shared by the shop, rider and admin paths (B23, B24 in
 * docs/bug-register-2026-12.md). customer_orders.status is the source of
 * truth; a store's allocation can lag behind it when an admin moves an order
 * by hand.
 */

/** The rider has the order and is collecting it from the stores. */
export const ORDER_STATUSES_AT_PICKUP = ['delivery_partner_assigned', 'picking_up'] as const;

/** Every store has handed over (or an admin said so): no pickup code is needed any more. */
export const ORDER_STATUSES_PAST_PICKUP = ['order_picked_up', 'in_transit', 'order_delivered'] as const;

export function isPastPickup(status: unknown): boolean {
  return (ORDER_STATUSES_PAST_PICKUP as readonly string[]).includes(String(status));
}

export function isAtPickup(status: unknown): boolean {
  return (ORDER_STATUSES_AT_PICKUP as readonly string[]).includes(String(status));
}
