import { beforeEach, describe, expect, it, vi } from 'vitest';

/** A reversed trade makes the account reading due at once, once per trade. */
const PAGE = '<script>g_steamID = "76561198000000001"; g_daysMyEscrow = 0; g_daysTheirEscrow = 0;</script>';
const apiPost = vi.hoisted(() => vi.fn(async () => ({ outcome: 'recorded' })));
vi.mock('../src/api/opnskin-client', () => ({
  apiPost,
  apiGet: async () => ({ probe: { url: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abcdefgh&l=english' }, transactions: [] }),
}));
vi.mock('../src/utils/sentry', () => ({ captureError: vi.fn() }));

import { checkAccountAfterReversal, checkTradeEligibility } from '../src/steam/trade-eligibility';

beforeEach(() => {
  apiPost.mockClear();
  const store: Record<string, unknown> = {};
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (k: string | string[]) => Object.fromEntries([k].flat().filter((x) => x in store).map((x) => [x, store[x]])),
        set: async (v: Record<string, unknown>) => void Object.assign(store, v),
      },
    },
  });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => PAGE })));
});

describe('account reading after a reversed trade', () => {
  it('reads again at once, then waits its normal turn', async () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1000));
    await checkTradeEligibility();
    await checkTradeEligibility();
    expect(apiPost).toHaveBeenCalledTimes(1);
    await checkAccountAfterReversal('T1');
    expect(apiPost).toHaveBeenCalledTimes(2);
    await checkAccountAfterReversal('T1');
    await checkTradeEligibility();
    expect(apiPost).toHaveBeenCalledTimes(2);
  });
});
