/** One value curve per game, and sites offered only for the games they take. */
vi.mock('../src/utils/sentry', () => ({ captureError: vi.fn() }));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SID = '76561198000000001';
const RUST = 252490;
let store: Record<string, unknown>;
let posted: Array<{ url: string; body: Record<string, unknown> }>;

function browser(perGameServer: boolean) {
  store = {};
  posted = [];
  const area = {
    get: async (k: string | string[]) => Object.fromEntries([k].flat().filter((x) => x in store).map((x) => [x, store[x]])),
    set: async (o: object) => void Object.assign(store, o),
    remove: async () => {},
  };
  vi.stubGlobal('chrome', {
    runtime: { sendMessage: async () => {}, getManifest: () => ({ version: '0' }) },
    storage: { local: area, session: area },
    cookies: { get: async ({ name }: { name: string }) => (name === 'steamLoginSecure' ? { value: `${SID}%7C%7Cx` } : null) },
  });
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') posted.push({ url, body: JSON.parse(String(init.body)) });
    const body = url.includes('/inventory/')
      ? { success: 1, total_inventory_count: 1, assets: [{ assetid: '1', classid: '1', instanceid: '0' }], descriptions: [{ classid: '1', instanceid: '0', market_hash_name: 'Metal Door', tradable: 1, marketable: 1 }] }
      : url.includes('/value/series') ? { steamId: SID, ...(perGameServer ? { appId: Number(new URL(url).searchParams.get('app')) } : {}), series: null } : { ok: true, changed: true };
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  }));
}

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());
const snapshots = () => posted.filter((p) => p.url.includes('/value/snapshot')).map((p) => p.body);

describe('value curve per game', () => {
  it('sends another game under its own app', async () => {
    browser(true);
    const { pushSnapshot } = await import('../src/core/value-sync');
    expect(await pushSnapshot(true, RUST)).toBe(true);
    expect(snapshots()).toEqual([{ steamId: SID, appId: RUST, holdings: { 'Metal Door': 1 } }]);
  });

  it('sends nothing of another game to a server that would file it under CS2', async () => {
    browser(false);
    const { pushSnapshot, fetchSeries } = await import('../src/core/value-sync');
    expect(await pushSnapshot(true, RUST)).toBe(false);
    expect(await fetchSeries(30, RUST)).toBeNull();
    expect(snapshots()).toEqual([]);
  });

  it('keeps the local notes of two games apart, CS2 where it always was', async () => {
    browser(true);
    const r = await import('../src/core/value-recorder');
    const note = (appId: number, total: number) => r.recordValue({ appId, steamId: SID, count: 1, priced: 1, total, at: Date.now() });
    await note(730, 100);
    await note(RUST, 7);
    expect((await r.getValueHistory(SID)).map((n) => n.v)).toEqual([100]);
    expect((await r.getValueHistory(SID, RUST)).map((n) => n.v)).toEqual([7]);
    expect((await r.getValueSnapshot(SID))?.total).toBe(100);
    expect(Object.keys(store.opnskin_value_history as object)).toEqual([SID, `${SID}:${RUST}`]);
  });
});

describe('other sites', () => {
  it('take CS2 items only', async () => {
    const { MARKETS, takesGame } = await import('../src/markets/keys');
    expect(MARKETS.every((m) => takesGame(m, 'cs2'))).toBe(true);
    expect(MARKETS.some((m) => ['rust', 'dota2', 'tf2'].some((g) => takesGame(m, g)))).toBe(false);
  });
});
