import { afterEach, describe, expect, it, vi } from 'vitest';
import { moveAmount, worth, type InventoryMove } from '../src/core/moves';
import { reversedTrades, withoutReversed, type ReversedTrade } from '../src/core/reversed-trades';

vi.mock('../src/steam/access-token', () => ({ getAccessToken: async () => ({ token: 'x' }), clearAccessToken: async () => {} }));

const H = 3_600_000, DAY = 24 * H, T0 = Date.UTC(2026, 11, 1);
const PRICE: Record<string, number> = { Knife: 200, AK: 20, AWP: 90 };
const side = (names: string[]) => ({ items: [...new Set(names)].map((n) => ({ name: n, count: names.filter((x) => x === n).length, price: PRICE[n], image: null })), count: names.length, value: names.reduce((s, n) => s + PRICE[n], 0) });
const mv = (day: number, out: string[], into: string[]): InventoryMove =>
  ({ key: String(T0 + day * DAY), at: T0 + day * DAY, exact: true, type: out.length && into.length ? 'trade' : out.length ? 'sale' : 'buy', out: side(out), in: side(into), opnskin: null, note: null });
const undone = (day: number, given: string[], received: string[]): ReversedTrade => ({ at: T0 + day * DAY + 20_000, appId: 730, given, received });
const notes = (moves: InventoryMove[], from = T0) => {
  const out = [];
  for (let t = from; t <= T0 + 30 * DAY; t += H) out.push({ t, v: 1000 + moves.filter((m) => m.at < t + H).reduce((s, m) => s + worth(m), 0) });
  return out;
};
const flat = (list: Array<{ v: number }>) => Math.max(...list.map((n) => n.v)) - Math.min(...list.map((n) => n.v));

describe('withoutReversed', () => {
  it('tells an undone sale once, as neither a sale nor a purchase, and keeps the value level', () => {
    const moves = [mv(10, ['Knife'], []), mv(13, [], ['Knife'])];
    const r = withoutReversed(moves, notes(moves), [undone(10, ['Knife'], [])]);
    expect(r.moves).toHaveLength(1);
    expect(r.moves[0]).toMatchObject({ type: 'reversed', at: T0 + 10 * DAY + 20_000, out: { value: 200 } });
    expect(moveAmount(r.moves[0])).toBeNull();
    expect(flat(notes(moves))).toBe(200);
    expect(flat(r.notes)).toBe(0);
  });

  it('leaves a real sale followed by the purchase of the same item alone', () => {
    const moves = [mv(10, ['AK'], []), mv(12, [], ['AK'])];
    expect(withoutReversed(moves, notes(moves), []).moves).toHaveLength(2);
    expect(withoutReversed(moves, notes(moves), [undone(3, ['AK', 'AWP'], [])]).moves.map((m) => m.type).sort()).toEqual(['buy', 'sale']);
  });

  it('handles an undone purchase and an undone trade', () => {
    const buy = [mv(10, [], ['Knife']), mv(11, ['Knife'], [])];
    expect(withoutReversed(buy, notes(buy), [undone(10, [], ['Knife'])]).moves.map((m) => m.type)).toEqual(['reversed']);
    const trade = [mv(10, ['Knife'], ['AWP']), mv(11, ['AWP'], ['Knife'])];
    const r = withoutReversed(trade, notes(trade), [undone(10, ['Knife'], ['AWP'])]);
    expect(r.moves).toMatchObject([{ type: 'reversed', out: { value: 200 }, in: { value: 90 } }]);
    expect(flat(r.notes)).toBe(0);
  });

  it('takes several trades undone at once out of the one return', () => {
    const moves = [mv(10, ['Knife'], []), mv(11, ['AWP'], []), mv(13, [], ['Knife', 'AWP', 'AK'])];
    const r = withoutReversed(moves, notes(moves), [undone(10, ['Knife'], []), undone(11, ['AWP'], [])]);
    expect(r.moves.map((m) => m.type).sort()).toEqual(['buy', 'reversed', 'reversed']);
    expect(r.moves.find((m) => m.type === 'buy')!.in.items.map((i) => i.name)).toEqual(['AK']);
    expect(flat(r.notes)).toBe(20);
  });

  it('knows the return when the trade is older than the period', () => {
    const moves = [mv(13, [], ['Knife'])];
    const r = withoutReversed(moves, notes(moves, T0 + 12 * DAY), [undone(10, ['Knife'], [])]);
    expect(r.moves.map((m) => m.type)).toEqual(['reversed']);
    expect(flat(r.notes)).toBe(0);
  });

  /** Seen between two readings: one move per item, dated at the earlier reading. */
  const seen = (day: number, out: string[], into: string[]): InventoryMove => ({ ...mv(day, out, into), key: `${T0 + day * DAY}:${[...out, ...into][0]}`, exact: false });

  it('finds items back one by one when Steam did not write the return', () => {
    const moves = [mv(8, ['Knife', 'AK', 'AWP'], []), seen(12, [], ['Knife']), seen(12, [], ['AK']), seen(12, [], ['AWP'])];
    const r = withoutReversed(moves, notes(moves), [undone(8, ['Knife', 'AK', 'AWP'], [])]);
    expect(r.moves).toMatchObject([{ type: 'reversed', exact: true, out: { count: 3, value: 310 } }]);
    expect(flat(r.notes)).toBe(0);
  });

  it('accepts a return dated before the trade: no reading fell in between', () => {
    const moves = [seen(7.5, [], ['Knife']), mv(8, ['Knife'], [])];
    const r = withoutReversed(moves, notes(moves), [undone(8, ['Knife'], [])]);
    expect(r.moves.map((m) => m.type)).toEqual(['reversed']);
    expect(flat(r.notes)).toBe(0);
  });

  it('needs no trace of the return, and never touches the value of now', () => {
    const moves = [mv(10, ['Knife'], []), mv(20, ['AK'], [])];
    const raw = notes(moves);
    const r = withoutReversed(moves, raw, [undone(10, ['Knife'], [])]);
    expect(r.moves.map((m) => m.type)).toEqual(['sale', 'reversed']);
    expect(r.notes.at(-1)).toEqual(raw.at(-1));
    expect(flat(r.notes)).toBe(20);
  });

  it('does not take a purchase for a return when the trade itself is not in the history', () => {
    const moves = [mv(12, [], ['Knife'])];
    expect(withoutReversed(moves, notes(moves), [undone(10, ['Knife'], [])]).moves.map((m) => m.type)).toEqual(['buy']);
  });
});

describe('reversedTrades', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads only the trades Steam undid, by item name, without the partner', async () => {
    const now = Math.floor(Date.now() / 1000);
    const asset = (classid: string) => ({ appid: 730, classid, instanceid: '0', amount: '1' });
    const store: Record<string, unknown> = {};
    vi.stubGlobal('chrome', {
      cookies: { get: async () => ({ value: '76561198000000001%7C%7Cx' }) },
      storage: { local: { get: async (k: string) => ({ [k]: store[k] }), set: async (o: object) => void Object.assign(store, o) } },
    });
    const pages = vi.fn(async (url: string) => new Response(JSON.stringify({ response: String(url).includes('start_after_time')
      ? { more: false, trades: [{ tradeid: '3', steamid_other: '9', time_init: now - 500, status: 6, assets_received: [asset('2')] }], descriptions: [{ appid: 730, classid: '2', instanceid: '0', market_hash_name: 'AWP' }] }
      : { more: true, trades: [{ tradeid: '1', steamid_other: '9', time_init: now - 100, status: 3, assets_given: [asset('1')] }, { tradeid: '2', steamid_other: '9', time_init: now - 200, status: 12, assets_given: [asset('1')] }], descriptions: [{ appid: 730, classid: '1', instanceid: '0', market_hash_name: 'Knife' }] } })));
    vi.stubGlobal('fetch', pages);
    const trades = await reversedTrades();
    expect(trades).toEqual([
      { at: (now - 200) * 1000, appId: 730, given: ['Knife'], received: [] },
      { at: (now - 500) * 1000, appId: 730, given: [], received: ['AWP'] },
    ]);
    const asked = pages.mock.calls.length;
    expect(await reversedTrades()).toEqual(trades);
    expect(pages.mock.calls.length).toBe(asked);
  });
});
