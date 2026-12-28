import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  apiGet: vi.fn(), apiPost: vi.fn(async (_path: string, _body: object) => ({})), steamId: vi.fn(), recheck: vi.fn(),
  matches: vi.fn(), token: vi.fn(), checkAccount: vi.fn(async () => undefined),
}));
vi.mock('../src/api/opnskin-client', () => ({ apiGet: m.apiGet, apiPost: m.apiPost, getOpnSkinSteamId: m.steamId }));
vi.mock('../src/steam/trade-history', () => ({ recheckTradeHistoryForRollback: m.recheck }));
vi.mock('../src/steam/trade-monitor', () => ({ steamAccountMatches: m.matches }));
vi.mock('../src/steam/access-token', () => ({ getAccessToken: m.token }));
vi.mock('../src/steam/trade-eligibility', () => ({ checkAccountAfterReversal: m.checkAccount }));
vi.mock('../src/utils/sentry', () => ({ captureError: vi.fn() }));

import { checkPendingVerifications } from '../src/steam/escrow-verifier';

const sale = (over: object = {}) => ({ transactionId: 'tx1', role: 'buyer', newAssetId: 'N1', itemClassId: 'C', itemInstanceId: 'I', steamTradeId: 'T1', ...over });
const pending = (...verifications: object[]) => m.apiGet.mockResolvedValue({ verifications });
const inventory = (assets: object[], tradable = 1) =>
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ assets, descriptions: [{ classid: 'C', instanceid: 'I', tradable }] })));
const item = (assetid: string) => ({ assetid, classid: 'C', instanceid: 'I' });

beforeEach(() => {
  vi.clearAllMocks();
  m.token.mockResolvedValue({ token: 't', steamId: 'ME' });
  m.steamId.mockResolvedValue('ME');
  m.matches.mockResolvedValue(true);
  m.recheck.mockResolvedValue({ status: 'not_found' });
  inventory([]);
});
afterEach(() => vi.unstubAllGlobals());

describe('the check at the end of escrow', () => {
  it('reports a rollback as a reversal, never as a found item', async () => {
    pending(sale());
    m.recheck.mockResolvedValue({ status: 'rollback', steamTradeStatus: 12 });
    await checkPendingVerifications();
    expect(m.apiPost).toHaveBeenCalledTimes(1);
    expect(m.apiPost).toHaveBeenCalledWith('/api/extension/trade-reversal', { transactionId: 'tx1', reason: 'verification_recheck_rollback_status_12', steamTradeId: 'T1' });
    expect(m.checkAccount).toHaveBeenCalledWith('T1');
  });
  it.each([['buyer', true], ['seller', false]])('trade still complete, %s side: found=%s', async (role, found) => {
    pending(sale({ role }));
    m.recheck.mockResolvedValue({ status: 'complete' });
    await checkPendingVerifications();
    expect(m.apiPost).toHaveBeenCalledWith('/api/extension/verify-item', { transactionId: 'tx1', found, role });
  });
  it.each([[1, true], [0, false]])('buyer holds the exact item (tradable flag %i)', async (flag, tradable) => {
    pending(sale());
    inventory([item('N1')], flag);
    await checkPendingVerifications();
    expect(m.apiPost).toHaveBeenCalledWith('/api/extension/verify-item', { transactionId: 'tx1', found: true, tradable, role: 'buyer' });
  });
  it('another copy of the same skin does not count for the buyer', async () => {
    pending(sale());
    inventory([item('OLD')]);
    await checkPendingVerifications();
    expect(m.apiPost).toHaveBeenCalledWith('/api/extension/verify-item', expect.objectContaining({ found: false }));
  });
  it.each([undefined, 'I'])('no usable asset id (%s): says nothing', async (newAssetId) => {
    pending(sale({ newAssetId }));
    await checkPendingVerifications();
    expect(m.apiPost).not.toHaveBeenCalled();
  });
  it('seller has the item back: reports it found', async () => {
    pending(sale({ role: 'seller' }));
    inventory([item('X')]);
    await checkPendingVerifications();
    expect(m.apiPost).toHaveBeenCalledWith('/api/extension/verify-item', expect.objectContaining({ found: true, role: 'seller' }));
  });
  it('says nothing from another Steam account', async () => {
    pending(sale());
    m.matches.mockResolvedValue(false);
    await checkPendingVerifications();
    expect(m.recheck).not.toHaveBeenCalled();
    expect(m.apiPost).not.toHaveBeenCalled();
  });
  it('says nothing when Steam does not give the inventory', async () => {
    pending(sale());
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 429 })));
    await checkPendingVerifications();
    expect(m.apiPost).not.toHaveBeenCalled();
  });
});
