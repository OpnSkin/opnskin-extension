import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchSeries } from '../src/core/value-sync';

afterEach(() => vi.unstubAllGlobals());

describe('fetchSeries', () => {
  it('gives the curve even when it cannot be stored', async () => {
    const answer = { steamId: '1', appId: 730, series: { points: [], moves: [] } };
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(answer), { status: 200 }));
    vi.stubGlobal('chrome', { storage: { local: { get: async () => ({}), set: async () => { throw new Error('QUOTA_BYTES quota exceeded'); } } } });
    expect(await fetchSeries(90)).toEqual(answer);
  });
});
