/**
 * The item lines of an order as the customer app and website read them (B54, B55).
 *
 * Both build an order's items from `store_orders[].order_items`. Since 2026-11-17 a line has no store until a shop
 * accepts it, and loses its store again when it is dropped as unavailable, so those lines were never sent: a waiting
 * or cancelled order showed "No items to show", and a delivered one did not say what was left out.
 */

/** Reads the lines with no store next to the usual ones. Always pair it with the `UNASSIGNED_ONLY` filter. */
export const CUSTOMER_ORDER_SELECT = `
  *,
  store_orders (
    *,
    order_items (*)
  ),
  unassigned_items:order_items!order_items_customer_order_id_fkey (*)
`;
export const UNASSIGNED_ONLY = ['unassigned_items.store_order_id', null] as const;

type Line = { item_status?: string | null; master_product_id?: string | null };
type StoreOrder = { order_items?: Line[] | null };

/** The apps look the catalogue product up through `products.master_product_id`; the line carries it itself. */
const withProduct = <T extends Line>(line: T): T =>
  line.master_product_id ? { ...line, products: { master_product_id: line.master_product_id } } : line;

/**
 * Puts the lines without a store where the clients can show them.
 *
 * - No store holds a line: they go into the first store entry, or into one stand-in entry (no store, still waiting)
 *   when there is none, so app builds already on phones show them. On an order that is not cancelled, the ones
 *   dropped as unavailable stay out.
 * - Otherwise they stay in `unassigned_items`: an older app shows every line of a store as delivered, without
 *   a word about it being unavailable. Newer builds read this list and label them.
 */
export function withAllOrderLines<T>(order: T): T {
  if (!order) return order;
  const row = order as {
    id?: string;
    status?: string;
    store_orders?: StoreOrder[] | null;
    unassigned_items?: Line[] | null;
  };

  let storeOrders: StoreOrder[] = (row.store_orders ?? []).map((so) => ({
    ...so,
    order_items: (so.order_items ?? []).map(withProduct),
  }));
  let unassigned = (row.unassigned_items ?? []).map(withProduct);

  if (storeOrders.every((so) => !so.order_items?.length)) {
    const shown = (line: Line) => row.status === 'order_cancelled' || line.item_status !== 'unavailable';
    const lines = unassigned.filter(shown);
    if (lines.length > 0) {
      const standIn = {
        id: `unassigned-${row.id}`,
        customer_order_id: row.id,
        store_id: null,
        delivery_partner_id: null,
        status: 'pending_at_store',
      };
      const [first = standIn, ...rest] = storeOrders;
      storeOrders = [{ ...first, order_items: lines }, ...rest];
      unassigned = unassigned.filter((line) => !shown(line));
    }
  }
  return { ...order, store_orders: storeOrders, unassigned_items: unassigned };
}
