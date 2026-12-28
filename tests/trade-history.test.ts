/**
 * The extension's reading of Steam's trade history (src/steam/trade-history.ts):
 * what it reports to OpnSkin for each Steam status.
 */
const apiPost = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('../src/api/opnskin-client', () => ({ apiPost }));
vi.mock('../src/steam/access-token', () => ({ getAccessToken: async () => ({ token: 't', steamId: '1' }), clearAccessToken: vi.fn() }));
const checkAccount = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../src/steam/trade-eligibility', () => ({ checkAccountAfterReversal: checkAccount }));
vi.mock('../src/utils/sentry', () => ({ captureError: vi.fn() }));

import { checkTradeHistory, recheckTradeHistoryForRollback } from '../src/steam/trade-history';

const steam = (trades: any[]) =>
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ response: { trades } }) })));
const escrow = (over: any = {}) => ({ transactionId: 'tx1', tradeOfferId: 'o1', steamTradeId: 'T1', expectedAssetId: 'A1', role: 'buyer', ...over });
const trade = (status: number, assets: any[] = [{ assetid: 'A1', new_assetid: 'N1' }]) => ({ tradeid: 'T1', status, assets_received: assets, assets_given: assets });
const posted = (path: string) => apiPost.mock.calls.filter((c: any) => c[0] === path).map((c: any) => c[1]);

beforeEach(() => apiPost.mockClear());

describe('trade history, buyer side', () => {
  it('complete + the listed item moved: reports verified with the new asset id', async () => {
    steam([trade(3)]);
    await checkTradeHistory([escrow()]);
    expect(posted('/api/extension/trade-history')[0]).toMatchObject({ steamTradeId: 'T1', verified: true, newAssetId: 'N1', originalAssetIds: ['A1'] });
  });
  it('complete but another item moved: reports unverified with the asset that moved (server sends to admin)', async () => {
    steam([trade(3, [{ assetid: 'B2', new_assetid: 'N2' }])]);
    await checkTradeHistory([escrow()]);
    expect(posted('/api/extension/trade-history')[0]).toMatchObject({ verified: false, originalAssetIds: ['B2'] });
  });
  it.each([5, 6, 7, 11, 12])('rollback status %i: reports a reversal', async (status) => {
    steam([trade(status)]);
    await checkTradeHistory([escrow()]);
    expect(posted('/api/extension/trade-reversal')[0]).toMatchObject({ reason: `trade_history_rollback_status_${status}` });
    expect(checkAccount).toHaveBeenCalledWith('T1');
  });
  it.each([4, 8, 9])('ambiguous status %i: reported as ambiguous, never as complete', async (status) => {
    steam([trade(status)]);
    await checkTradeHistory([escrow()]);
    expect(posted('/api/extension/trade-reversal')[0].reason).toContain('ambiguous');
    expect(posted('/api/extension/trade-history')).toHaveLength(0);
  });
  it('trade not in history yet: reports nothing', async () => {
    steam([{ ...trade(3), tradeid: 'OTHER' }]);
    await checkTradeHistory([escrow()]);
    expect(apiPost).not.toHaveBeenCalled();
  });
  it('sale with no Steam trade id: not checked at all', async () => {
    steam([trade(3)]);
    await checkTradeHistory([escrow({ steamTradeId: undefined })]);
    expect(apiPost).not.toHaveBeenCalled();
  });
  it('Steam down: reports nothing, no crash', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500 })));
    await checkTradeHistory([escrow()]);
    expect(apiPost).not.toHaveBeenCalled();
  });
});

describe('trade history, seller side and recheck', () => {
  it('seller reads the items he gave', async () => {
    steam([{ tradeid: 'T1', status: 3, assets_given: [{ assetid: 'A1', new_assetid: 'N1' }], assets_received: [] }]);
    await checkTradeHistory([escrow({ role: 'seller' })]);
    expect(posted('/api/extension/trade-history')[0]).toMatchObject({ verified: true });
  });
  it('recheck before payout sees a trade-protection rollback (12)', async () => {
    steam([trade(12)]);
    expect((await recheckTradeHistoryForRollback(escrow() as any)).status).toBe('rollback');
  });
});
