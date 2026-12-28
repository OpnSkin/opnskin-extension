import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installChrome, type FakeChrome } from './support/chrome';

const m = vi.hoisted(() => ({
  active: vi.fn(), status: vi.fn(), rollback: vi.fn(async () => ({})), receipt: vi.fn(async () => ({})), post: vi.fn(async () => ({})),
  detect: vi.fn(async () => ({ success: true })), token: vi.fn(), clear: vi.fn(async () => undefined), history: vi.fn(async (_t: object[]) => undefined),
  sent: vi.fn(async () => ({ success: true })), cancel: vi.fn(async () => ({ success: true })),
  ApiError: class ApiError extends Error {
    constructor(message: string, readonly status: number) { super(message); }
  },
}));
vi.mock('../src/api/opnskin-client', () => ({
  fetchActiveTrades: m.active, notifyTradeStatus: m.status, reportRollback: m.rollback, confirmReceipt: m.receipt,
  apiPost: m.post, detectIncomingTrade: m.detect, ApiError: m.ApiError,
}));
vi.mock('../src/steam/access-token', () => ({ getAccessToken: m.token, clearAccessToken: m.clear }));
vi.mock('../src/steam/trade-history', () => ({ checkTradeHistory: m.history }));
vi.mock('../src/steam/confirm-sent', () => ({ confirmSentOrWithdraw: m.sent }));
vi.mock('../src/steam/cancel-trade', () => ({ cancelOutgoingTradeOffer: m.cancel }));
vi.mock('../src/utils/sentry', () => ({ captureError: vi.fn() }));

import { checkMonitoredTrades, getMonitoredTrades } from '../src/steam/trade-monitor';

const ME = '76561198000000001';
const PARTNER = '76561197960265729'; // account id 1
const ACTIVE = 2, ACCEPTED = 3, CANCELED = 6, UNCONFIRMED = 9;

let browser: FakeChrome;
const server = (...trades: object[]) => m.active.mockResolvedValue({ steamId: ME, trades });
const sale = (over: object = {}) => ({ transactionId: 'tx1', tradeOfferId: 'o1', role: 'buyer', status: 'TRADE_SENT', phase: 'pending', expectedAssetId: 'A1', otherSteamId: PARTNER, ...over });
const inEscrow = (over: object = {}) => sale({ status: 'IN_ESCROW', phase: 'escrow', steamTradeId: 'T1', ...over });
const offer = (state: number, over: object = {}) => ({
  tradeofferid: 'o1', accountid_other: 1, trade_offer_state: state, is_our_offer: false, time_created: Math.floor(Date.now() / 1000), tradeid: 'T1',
  items_to_receive: [{ assetid: 'A1', new_assetid: 'N1', classid: 'C', instanceid: 'I' }], ...over,
});
const steam = (...offers: object[]) =>
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ response: { trade_offers_received: offers } })));

beforeEach(() => {
  vi.clearAllMocks();
  browser = installChrome();
  m.token.mockResolvedValue({ token: 't', steamId: ME });
  m.status.mockResolvedValue({ success: true });
});
afterEach(() => vi.unstubAllGlobals());

describe('trades waiting for the buyer', () => {
  it('an accepted offer is reported with Steam\'s trade id and moves to escrow', async () => {
    server(sale());
    steam(offer(ACCEPTED));
    await checkMonitoredTrades();
    expect(m.status).toHaveBeenCalledWith('o1', ACCEPTED, 'T1');
    expect(m.receipt).toHaveBeenCalledWith('tx1', expect.objectContaining({ tradeid: 'T1' }));
    expect(await getMonitoredTrades()).toMatchObject([{ phase: 'escrow', steamTradeId: 'T1', newAssetId: 'N1', otherSteamId: PARTNER }]);
  });
  it('a cancelled offer is reported and forgotten', async () => {
    server(sale());
    steam(offer(CANCELED));
    await checkMonitoredTrades();
    expect(m.rollback).toHaveBeenCalledWith('tx1', expect.stringContaining('Canceled'));
    expect(await getMonitoredTrades()).toEqual([]);
  });
  it('an offer Steam does not list proves nothing', async () => {
    server(sale());
    steam();
    await checkMonitoredTrades();
    expect(m.rollback).not.toHaveBeenCalled();
    expect(m.status).not.toHaveBeenCalled();
  });
  it('the seller\'s active offer is confirmed as sent', async () => {
    server(sale({ role: 'seller' }));
    steam(offer(ACTIVE, { is_our_offer: true }));
    await checkMonitoredTrades();
    expect(m.sent).toHaveBeenCalledWith('tx1', 'o1');
  });
  it.each([[1, 0], [5, 1]])('an offer unconfirmed on the phone for %i h: %i cancel', async (hours, times) => {
    server(sale({ role: 'seller' }));
    steam(offer(UNCONFIRMED, { is_our_offer: true, time_created: Math.floor(Date.now() / 1000) - hours * 3600 }));
    await checkMonitoredTrades();
    expect(m.cancel).toHaveBeenCalledTimes(times);
  });
});

describe('who and what the monitor trusts', () => {
  it('stands down on another Steam account', async () => {
    server(sale());
    steam(offer(CANCELED));
    m.token.mockResolvedValue({ token: 't', steamId: '76561198000000009' });
    await checkMonitoredTrades();
    expect(m.rollback).not.toHaveBeenCalled();
  });
  it('forgets trades the server no longer lists, but not when the server is down', async () => {
    browser.local.opnskin_monitored_trades = [{ ...sale({ transactionId: 'old' }), startedAt: Date.now() }];
    steam();
    m.active.mockRejectedValueOnce(new Error('down'));
    await checkMonitoredTrades();
    expect(await getMonitoredTrades()).toHaveLength(1);
    server();
    await checkMonitoredTrades();
    expect(await getMonitoredTrades()).toEqual([]);
  });
  it('links an offer the server does not know only when partner and item match', async () => {
    server(sale({ tradeOfferId: null, status: 'ACCEPTED' }));
    steam(offer(ACTIVE, { tradeofferid: 'other-partner', accountid_other: 2 }),
      offer(ACTIVE, { tradeofferid: 'other-item', items_to_receive: [{ assetid: 'Z' }] }),
      offer(ACTIVE, { tradeofferid: 'right' }));
    await checkMonitoredTrades();
    expect(m.detect).toHaveBeenCalledTimes(1);
    expect(m.detect).toHaveBeenCalledWith(expect.objectContaining({ tradeOfferId: 'right', partnerSteamId: PARTNER }));
  });
});

describe('trades in escrow', () => {
  const checkedId = () => m.history.mock.calls.at(-1)?.[0];

  it('a missing trade id is read from Steam and given to the server', async () => {
    server(inEscrow({ steamTradeId: null }));
    steam(offer(ACCEPTED));
    await checkMonitoredTrades();
    expect(m.status).toHaveBeenCalledWith('o1', ACCEPTED, 'T1');
    expect(checkedId()).toMatchObject([{ steamTradeId: 'T1' }]);
  });
  it('the same trade id is not reported again', async () => {
    server(inEscrow());
    steam(offer(ACCEPTED));
    await checkMonitoredTrades();
    expect(m.status).not.toHaveBeenCalled();
    expect(checkedId()).toMatchObject([{ steamTradeId: 'T1' }]);
  });
  it('a false trade id from the server is reported once, and Steam\'s own is the one watched', async () => {
    server(inEscrow({ steamTradeId: '999' }));
    steam(offer(ACCEPTED));
    m.status.mockRejectedValue(new m.ApiError('conflict', 409));
    await checkMonitoredTrades();
    expect(m.status).toHaveBeenCalledWith('o1', ACCEPTED, 'T1');
    expect(checkedId()).toMatchObject([{ steamTradeId: 'T1' }]);
    await checkMonitoredTrades();
    expect(m.status).toHaveBeenCalledTimes(1);
  });
  it('a false trade id is reported again when the server could not be reached', async () => {
    server(inEscrow({ steamTradeId: '999' }));
    steam(offer(ACCEPTED));
    m.status.mockRejectedValueOnce(new Error('offline'));
    await checkMonitoredTrades();
    await checkMonitoredTrades();
    expect(m.status).toHaveBeenCalledTimes(2);
  });
  it('an offer that is no longer accepted is a reversal', async () => {
    server(inEscrow());
    steam(offer(CANCELED));
    await checkMonitoredTrades();
    expect(m.post).toHaveBeenCalledWith('/api/extension/trade-reversal', expect.objectContaining({ transactionId: 'tx1', newState: CANCELED }));
  });
});
