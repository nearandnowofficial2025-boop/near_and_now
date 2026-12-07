import { describe, expect, it, vi } from 'vitest';

const maybeSingle = vi.fn();
vi.mock('../config/database.js', () => ({
  supabaseAdmin: {
    from: () => ({ select: () => ({ eq: () => ({ eq: () => ({ maybeSingle }) }) }) }),
  },
}));

import { claimStatus } from './orderPlacementGuard.js';

describe('claimStatus', () => {
  it("reports 'placed' with the order once the first attempt has one", async () => {
    maybeSingle.mockResolvedValueOnce({ data: { order_id: 'o1' }, error: null });
    await expect(claimStatus('c', 'k')).resolves.toEqual({ state: 'placed', orderId: 'o1' });
  });

  it("reports 'pending' while the first attempt is still running", async () => {
    maybeSingle.mockResolvedValueOnce({ data: { order_id: null }, error: null });
    await expect(claimStatus('c', 'k')).resolves.toEqual({ state: 'pending' });
  });

  it("reports 'gone' when the first attempt failed and released its claim", async () => {
    maybeSingle.mockResolvedValueOnce({ data: null, error: null });
    await expect(claimStatus('c', 'k')).resolves.toEqual({ state: 'gone' });
  });

  it("keeps waiting ('pending') on a read error, never 'gone'", async () => {
    maybeSingle.mockResolvedValueOnce({ data: null, error: { message: 'boom' } });
    await expect(claimStatus('c', 'k')).resolves.toEqual({ state: 'pending' });
  });
});
