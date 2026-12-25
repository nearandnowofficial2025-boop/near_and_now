import { describe, it, expect } from 'vitest';
import { billAfterDroppedLines } from './codBill.js';

describe('billAfterDroppedLines (B50): the cash asked for is always whole rupees', () => {
  it('order NN20261224-0012: ₹177 of items left and ₹15 of fees is ₹192, not ₹191.90', () => {
    expect(billAfterDroppedLines({ total: 2696, subtotal: 2681.1, discount: 0 }, 2504.1, 0)).toEqual({ total: 192, subtotal: 177, discount: 0 });
  });

  it('dropping items one at a time ends on the same bill as dropping them together, whatever the paise', () => {
    for (let p = 0; p < 100; p++) {
      const kept = 40 + p / 100;
      const [a, b] = [33.35, 12.4 + p / 100];
      const subtotal = Math.round((kept + a + b) * 100) / 100;
      const start = { subtotal, discount: 0, total: Math.round(subtotal + 15) };
      const together = billAfterDroppedLines(start, a + b, 0);
      const oneByOne = billAfterDroppedLines(billAfterDroppedLines(start, a, 0), b, 0);
      expect(together.total).toBe(Math.round(Math.round((kept + 15) * 100) / 100));
      expect(oneByOne).toEqual(together);
    }
  });

  it('keeps the tip and the coupon', () => {
    // 100.40 - 10.04 + 15 fees + 20 tip = 125.36 → 125; the ₹50.20 line gives back its ₹5.02 of coupon.
    expect(billAfterDroppedLines({ total: 125, subtotal: 100.4, discount: 10.04 }, 50.2, 5.02)).toEqual({ total: 80, subtotal: 50.2, discount: 5.02 });
  });

  it('with an add-on paid online, the cash is what is rounded', () => {
    // 60.10 left + a ₹13.10 add-on paid online + ₹15: the rider collects 75, not 75.10 or 74.90.
    const bill = billAfterDroppedLines({ total: 128.1, subtotal: 113.1, discount: 0 }, 39.9, 0, 13.1);
    expect(bill).toEqual({ total: 88.1, subtotal: 73.2, discount: 0 });
  });

  it('an order with no usable subtotal still loses the dropped lines, and never goes below zero', () => {
    expect(billAfterDroppedLines({ total: 115, subtotal: 0, discount: 0 }, 50, 0).total).toBe(65);
    expect(billAfterDroppedLines({ total: 20, subtotal: 0, discount: 0 }, 50, 0).total).toBe(0);
  });
});
