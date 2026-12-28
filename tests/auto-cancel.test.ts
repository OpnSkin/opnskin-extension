import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingAction } from '../src/utils/types';

const m = vi.hoisted(() => ({
  confirm: vi.fn(async (_id: string) => undefined), steamId: vi.fn(), token: vi.fn(), clear: vi.fn(async () => undefined), cancel: vi.fn(), matches: vi.fn(),
}));
vi.mock('../src/api/opnskin-client', () => ({ confirmTradeCancelled: m.confirm, getOpnSkinSteamId: m.steamId }));
vi.mock('../src/steam/access-token', () => ({ getAccessToken: m.token, clearAccessToken: m.clear }));
vi.mock('../src/steam/cancel-trade', () => ({ cancelOutgoingTradeOffer: m.cancel }));
vi.mock('../src/steam/trade-monitor', () => ({ steamAccountMatches: m.matches }));
vi.mock('../src/utils/sentry', () => ({ captureError: vi.fn() }));

import { processCancelTrade } from '../src/steam/auto-cancel';

const sales = (...ids: string[]) => ids.map((id) => ({ action: 'cancel_trade', transaction: { id } }) as PendingAction);
/** What Steam's API says of the offer; undefined = it knows no such offer. */
const offerState = (state?: number) =>
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ response: state === undefined ? {} : { offer: { trade_offer_state: state } } })));

beforeEach(() => {
  vi.clearAllMocks();
  m.token.mockResolvedValue({ token: 't', steamId: 'ME' });
  m.steamId.mockResolvedValue('ME');
  m.matches.mockResolvedValue(true);
});
afterEach(() => vi.unstubAllGlobals());

// Confirming a cancel refunds the buyer: it must never happen while the item may be on its way.
describe('when a cancelled offer is confirmed to OpnSkin', () => {
  it('Steam cancelled it: every sale of the offer is confirmed', async () => {
    m.cancel.mockResolvedValue({ success: true });
    await processCancelTrade('o1', sales('a', 'b'));
    expect(m.confirm.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);
  });
  it('one refused confirmation does not stop the others', async () => {
    m.cancel.mockResolvedValue({ success: true });
    m.confirm.mockRejectedValueOnce(new Error('500'));
    await processCancelTrade('o1', sales('a', 'b'));
    expect(m.confirm).toHaveBeenCalledTimes(2);
  });
  it('Steam failed: not confirmed', async () => {
    m.cancel.mockResolvedValue({ success: false, error: '429' });
    await processCancelTrade('o1', sales('a'));
    expect(m.confirm).not.toHaveBeenCalled();
  });
  it.each([[3, 0], [11, 0], [6, 1], [7, 1], [10, 1]])('no longer active, real state %i: %i confirmation', async (state, times) => {
    m.cancel.mockResolvedValue({ success: false, alreadyAccepted: true });
    offerState(state);
    await processCancelTrade('o1', sales('a'));
    expect(m.confirm).toHaveBeenCalledTimes(times);
  });
  it('no longer active and Steam silent on the state: not confirmed', async () => {
    m.cancel.mockResolvedValue({ success: false, alreadyAccepted: true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })));
    await processCancelTrade('o1', sales('a'));
    expect(m.confirm).not.toHaveBeenCalled();
  });
  it('an offer that never existed is confirmed only from the right Steam account', async () => {
    m.cancel.mockResolvedValue({ success: false, noMatch: true });
    offerState(undefined);
    m.matches.mockResolvedValue(false);
    await processCancelTrade('o1', sales('a'));
    expect(m.confirm).not.toHaveBeenCalled();
    m.matches.mockResolvedValue(true);
    await processCancelTrade('o1', sales('a'));
    expect(m.confirm).toHaveBeenCalledTimes(1);
  });
  it('"unknown" that the API contradicts is not confirmed', async () => {
    m.cancel.mockResolvedValue({ success: false, noMatch: true });
    offerState(2);
    await processCancelTrade('o1', sales('a'));
    expect(m.confirm).not.toHaveBeenCalled();
  });
});
