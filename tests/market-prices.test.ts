/** The sell sheet's prices on the other sites: under the cheapest there, never under OpnSkin. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchMarketPrices, opnskinPriceUnder, undercut } from '../src/markets/market-prices';

afterEach(() => vi.unstubAllGlobals());

describe('one cent under the cheapest', () => {
  it('in dollars, never under one cent', () => {
    expect(undercut(3610, 1.17)).toBe(4223);
    expect(undercut(1, 1.17)).toBe(1);
  });
  it('OpnSkin comes down just enough, at any rate', () => {
    for (const rate of [0.97, 1, 1.0833, 1.17, 1.4142]) {
      for (let cents = 2; cents < 6000; cents += 7) {
        const eur = opnskinPriceUnder(cents, rate);
        if (eur > 0.01) expect(Math.ceil(eur * rate * 100)).toBeLessThanOrEqual(cents);
        expect(Math.ceil((eur + 0.02) * rate * 100)).toBeGreaterThan(cents);
      }
    }
  });
});

describe('asking the prices', () => {
  it('sends each name once, 100 at a time, without the account', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      const names = new URL(url).searchParams.getAll('n');
      return new Response(JSON.stringify({ prices: Object.fromEntries(names.map((n) => [n, null])) }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const names = Array.from({ length: 150 }, (_, i) => `AK-47 | ${i} & co`);
    expect(Object.keys(await fetchMarketPrices([...names, names[0]]))).toHaveLength(150);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([, init]) => init?.credentials === 'omit')).toBe(true);
  });
  it('a server that cannot answer is an error, not "no price"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
    await expect(fetchMarketPrices(['x'])).rejects.toThrow('404');
  });
});
