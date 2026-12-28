import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ notify: vi.fn(async (_payload: { assets: Array<{ assetid: string }> }) => ({ success: true })) }));
vi.mock('../src/api/opnskin-client', () => ({ getOpnSkinSteamId: async () => 'ME', notifyInventory: m.notify }));
vi.mock('../src/steam/access-token', () => ({ getAccessToken: async () => ({ token: 't', steamId: 'ME' }) }));
vi.mock('../src/utils/sentry', () => ({ captureError: vi.fn() }));
vi.mock('../src/core/price-cache', () => ({ addClassMap: async () => undefined }));

import { fetchAndSyncInventory } from '../src/steam/inventory-fetcher';

const steamPages = (pages: Record<string, object>) => {
  const f = vi.fn(async (url: string) => Response.json(pages[new URL(url).searchParams.get('start_assetid') ?? 'first']));
  vi.stubGlobal('fetch', f);
  return f;
};
const sent = () => m.notify.mock.calls[0][0].assets.map((a) => a.assetid);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('chrome', { tabs: { query: async () => [] } });
});
afterEach(() => vi.unstubAllGlobals());

describe('the inventory sent to the sell page', () => {
  it('goes past the first 2,000 items', async () => {
    const f = steamPages({ first: { assets: [{ assetid: '1' }], more_items: 1, last_assetid: '1' }, 1: { assets: [{ assetid: '2' }] } });
    await fetchAndSyncInventory();
    expect(sent()).toEqual(['1', '2']);
    expect(f).toHaveBeenCalledTimes(2);
  });
  it('sends the first pages of an inventory the site would refuse whole', async () => {
    const big = { classid: 'C', market_hash_name: 'x'.repeat(5_000_000) };
    steamPages({
      first: { assets: [{ assetid: '1' }], descriptions: [big], more_items: 1, last_assetid: '1' },
      1: { assets: [{ assetid: '2' }], descriptions: [big], more_items: 1, last_assetid: '2' },
    });
    await fetchAndSyncInventory();
    expect(sent()).toEqual(['1']);
  });
  it('stops when Steam gives nowhere to continue from', async () => {
    const f = steamPages({ first: { assets: [{ assetid: '1' }], more_items: 1 } });
    await fetchAndSyncInventory();
    expect(sent()).toEqual(['1']);
    expect(f).toHaveBeenCalledTimes(1);
  });
});
