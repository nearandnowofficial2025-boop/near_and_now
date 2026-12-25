const paise = (n: number) => Math.round(n * 100) / 100;

export interface Bill {
  total: number;
  subtotal: number;
  discount: number;
}

/**
 * A cash order's bill after lines worth `gross` (which carried `discountBack` of the coupon) are dropped.
 *
 * Checkout rounds what the customer owes to the whole rupee, but the lines were taken off that rounded total to the
 * paisa, so the rider was told to collect ₹191.90 for ₹177 of items and ₹15 of fees (B50). The new total is worked out
 * from its parts and rounded the same way. Add-ons already paid online (`paidOnline`) stay exact: what is rounded is
 * the cash, total - paidOnline (deliveryPartner.controller.ts cashToCollect).
 */
export function billAfterDroppedLines(bill: Bill, gross: number, discountBack: number, paidOnline = 0): Bill {
  const subtotal = Math.max(0, paise(bill.subtotal - gross));
  const discount = Math.max(0, paise(bill.discount - discountBack));
  // Fees and tip: whole rupees in total. What is left over is checkout's rounding, which is always in (-0.5, 0.5].
  const charges = Math.ceil(paise(bill.total - bill.subtotal + bill.discount) - 0.5);
  const exact =
    bill.subtotal >= gross ? subtotal - discount + charges : bill.total - (gross - discountBack); // subtotal unusable
  return { subtotal, discount, total: Math.max(0, paise(Math.round(paise(exact - paidOnline)) + paidOnline)) };
}
