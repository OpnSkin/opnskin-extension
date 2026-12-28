/** What a DMarket refusal says, the protected items in the value, the own trade restriction. */
vi.mock('../src/utils/sentry', () => ({ captureError: vi.fn() }));
vi.mock('../src/markets/dmarket-sign', () => ({ dmarketHeaders: async () => ({}) }));
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dmarketList } from '../src/markets/dmarket';
import { protectedHoldings } from '../src/core/steam-inventory';
import { ownTradeBlock } from '../src/core/trade-status';
import { classifyMessage } from '../src/steam/trade-eligibility';

afterEach(() => vi.unstubAllGlobals());
const answer = (body: unknown, status = 200) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));

describe('DMarket refusal', () => {
  it('keeps the reasonCode, not the generic code', async () => {
    answer({ failed: [{ code: 'FailedPrecondition', message: 'listing not eligible', reasonCode: 'SELLER_NOT_TRADABLE' }] });
    await expect(dmarketList({ publicKey: 'a', secretKey: 'b' }, 'x', 100)).rejects.toMatchObject({ code: 'SELLER_NOT_TRADABLE' });
  });
});

describe('trade-protected items', () => {
  it('counts them by name', async () => {
    answer({ assets: [{ classid: '1', instanceid: '0' }, { classid: '1', instanceid: '0' }], descriptions: [{ classid: '1', instanceid: '0', market_hash_name: 'AK' }] });
    expect(await protectedHoldings('7')).toEqual({ AK: 2 });
  });
  it('a rate limit is no answer, not an empty list', async () => {
    answer({}, 429);
    expect(await protectedHoldings('7')).toBeNull();
  });
});

describe('own trade restriction', () => {
  const reading = { sessionSteamId: 'me', canTrade: false, blocker: 'self', reason: 'TRADE_BAN', message: 'no', myEscrowDays: null, theirEscrowDays: null, at: 1000 } as const;
  it('shows for this account while fresh', () => {
    expect(ownTradeBlock(reading, 'me', 2000)).toBe('no');
    expect(ownTradeBlock(reading, 'other', 2000)).toBeNull();
    expect(ownTradeBlock(reading, 'me', 1000 + 25 * 3_600_000)).toBeNull();
    expect(ownTradeBlock({ ...reading, reason: 'NEW_DEVICE' }, 'me', 2000)).toBeNull();
  });
  it('a reversal cooldown counts as a trade ban', () => {
    expect(classifyMessage('You are on a trade cooldown because you recently reversed trades')).toEqual({ blocker: 'self', reason: 'TRADE_BAN' });
  });
});
