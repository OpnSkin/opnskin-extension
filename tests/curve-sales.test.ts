import { describe, expect, it } from 'vitest';
import { blend, buildCurve, gapAreas, yAt, type CurveShape } from '../src/core/curve';
import { moveAmount, withMarketSales, type InventoryMove } from '../src/core/moves';
import { csfloatSale, dmarketSale } from '../src/markets/sale-steps';

const H = 3_600_000, DAY = 24 * H, T0 = Date.UTC(2026, 11, 1), END = T0 + 30 * DAY - H;
const side = (value: number, name = 'AWP') => ({ items: value ? [{ name, count: 1, price: value, image: null }] : [], count: value ? 1 : 0, value });
const move = (day: number, given: number, got = 0, o: Partial<InventoryMove> = {}): InventoryMove =>
  ({ key: String(T0 + day * DAY), at: T0 + day * DAY, exact: true, type: given && got ? 'trade' : got ? 'buy' : 'sale', out: side(given), in: side(got), opnskin: null, note: null, ...o });
/** An inventory worth 1000 at the start, moved by `moves` only. */
const notes = (moves: InventoryMove[], from = T0) => {
  const out = [];
  for (let t = from; t <= END; t += H) out.push({ t, v: 1000 + moves.filter((m) => m.at < t + H).reduce((s, m) => s + m.in.value - m.out.value, 0) });
  return out;
};
const curve = (moves: InventoryMove[], o: { from?: number; reading?: string; width?: number } = {}) =>
  buildCurve({ notes: notes(moves, o.from), moves, bucketMs: DAY, width: o.width ?? 380, height: 172, reading: o.reading })!;
/** Every cube area stands on the line or on the area under it, and every picture on what it is about. */
function attached(c: CurveShape) {
  const areas = gapAreas(c);
  for (const [i, a] of areas.entries()) {
    const foot = a.bottom.map(([x]) => yAt(c.line, x) - c.gaps.slice(c.gaps.findIndex((g) => g.key === a.key) + 1).reduce((s, g) => s + yAt(c.line.map(([px], k) => [px, g.h[k]] as const), x), 0));
    a.bottom.forEach(([, y], k) => expect(y, `area ${i}`).toBeCloseTo(foot[k], 3));
    a.top.forEach(([, y], k) => expect(y).toBeLessThanOrEqual(a.bottom[k][1] + 1e-6));
  }
}

describe('buildCurve', () => {
  it('draws a drop as a soft slope around its moment, flat elsewhere', () => {
    const c = curve([move(15, 300)]);
    const x = c.xOf(T0 + 15 * DAY);
    const flat = (pts: typeof c.line) => Math.max(...pts.map(([, y]) => y)) - Math.min(...pts.map(([, y]) => y));
    expect(flat(c.line.filter(([px]) => px < x - 56))).toBeLessThan(1);
    expect(flat(c.line.filter(([px]) => px > x + 56))).toBeLessThan(1);
    expect(c.line.at(-1)![1] - c.line[0][1]).toBeGreaterThan(80);
    // Never steeper than two pixels down for one across.
    expect(Math.max(...c.line.slice(1).map(([px, py], i) => (py - c.line[i][1]) / (px - c.line[i][0])))).toBeLessThan(2.2);
    expect(c.marks.map((m) => Math.round(m.x))).toEqual([Math.round(x)]);
    attached(c);
  });

  it('fills the gap with what comes in: the cubes do not pile up', () => {
    const c = curve([move(8, 200), move(14, 0, 200), move(20, 200)]);
    const at = (key: string, day: number) => yAt(c.line.map(([x], k) => [x, c.gaps.find((g) => g.key === key)!.h[k]] as const), c.xOf(T0 + day * DAY));
    const first = String(T0 + 8 * DAY);
    expect(at(first, 11)).toBeGreaterThan(20);
    expect(at(first, 26)).toBeCloseTo(0, 1);
    expect(c.gaps).toHaveLength(2);
    attached(c);
  });

  it('shows the biggest moments only, and always the one being read', () => {
    const moves = [3, 9, 15, 21, 27].map((d, i) => move(d, 60 + i * 10));
    expect(curve(moves).marks.flatMap((m) => m.keys)).toEqual(moves.slice(1).map((m) => m.key));
    expect(curve(moves, { width: 320 }).marks).toHaveLength(3);
    const small = move(6, 3);
    expect(curve([...moves, small]).marks.flatMap((m) => m.keys)).not.toContain(small.key);
    expect(curve([...moves, small], { reading: small.key }).marks.flatMap((m) => m.keys)).toContain(small.key);
  });

  it('shares one mark between moves too close to tell apart', () => {
    expect(curve([move(15, 300), move(16, 100)]).marks.map((m) => m.keys.length)).toEqual([2]);
  });

  it('never overlaps two marks, wherever the moves fall', () => {
    for (let seed = 1; seed < 40; seed++) {
      const moves = Array.from({ length: 9 }, (_, i) => move(((seed * 7.3 + i * i * 3.1) % 29) + 0.5, 60 + i * 5));
      const xs = curve(moves).marks.map((m) => Math.min(380 - 36, Math.max(36, m.x)));
      xs.slice(1).forEach((x, i) => expect(x - xs[i]).toBeGreaterThanOrEqual(62));
    }
  });

  it('ends on the real value, even when the item left today', () => {
    const c = curve([move(29.8, 300)]);
    expect(c.line.at(-1)![0]).toBeCloseTo(366);
    expect(c.line.at(-1)![1]).toBeCloseTo(172 - 22, 0);
    expect(buildCurve({ notes: [], moves: [], bucketMs: DAY, width: 380, height: 172 })).toBeNull();
  });
});

describe('blend', () => {
  const moves = [move(3, 150), move(12, 0, 120), move(27, 200)];
  const month = curve(moves);
  const week = curve(moves, { from: T0 + 23 * DAY });

  it('keeps cubes and pictures on the line at every frame, both ways', () => {
    for (const [from, to] of [[month, week], [week, month]]) {
      for (let k = 0; k <= 1; k += 0.1) {
        const c = blend(from, to, k);
        attached(c);
        for (const m of c.marks) expect(m.lift).toBeGreaterThanOrEqual(-1e-6);
      }
    }
  });

  it('glides what is in both periods, grows what is new, sinks what is gone', () => {
    const last = String(T0 + 27 * DAY);
    const half = blend(month, week, 0.5);
    const x = (c: CurveShape) => c.marks.find((m) => m.keys.includes(last))!;
    expect(x(half).x).toBeCloseTo((x(month).x + x(week).x) / 2);
    expect(x(half).opacity).toBe(1);
    // The ones of the month alone are fading, on their way to the left edge.
    const early = (k: number) => blend(month, week, k).marks.find((m) => m.keys.includes(String(T0 + 3 * DAY)));
    expect(early(0.25)!.opacity).toBeCloseTo(0.5);
    expect(early(0.25)!.x).toBeLessThan(x(month).x);
    expect(early(0.5)).toBeUndefined();
    expect(blend(month, week, 1)).toBe(week);
  });
});

describe('moves', () => {
  it('says what is known and what is estimated', () => {
    expect(moveAmount(move(1, 90))).toEqual({ eur: 90, estimate: true });
    expect(moveAmount(move(1, 90, 0, { opnskin: 88 }))).toEqual({ eur: 88, estimate: false });
    expect(moveAmount(move(1, 90, 0, { note: { kind: null, amountCents: 7000 } }))).toEqual({ eur: 70, estimate: false });
    expect(moveAmount(move(1, 0, 90))).toEqual({ eur: -90, estimate: true });
    expect(moveAmount(move(1, 180, 230, { note: { kind: null, amountCents: -4500 } }))).toEqual({ eur: 5, estimate: true });
    expect(moveAmount(move(1, 90, 0, { note: { kind: 'gift', amountCents: null } }))).toBeNull();
  });

  it('names the site of a sale seen by this browser, once, in EUR', () => {
    const sales = [{ at: T0 + DAY, asset: '1', name: 'AWP', market: 'csfloat' as const, priceCents: 10800 }];
    const [a, b] = withMarketSales([move(2, 90), move(3, 90)], sales, 1.08);
    expect(a.market).toEqual({ id: 'csfloat', price: 100 });
    expect(b.market).toBeUndefined();
    expect(withMarketSales([move(20, 90)], sales, 1.08)[0].market).toBeUndefined();
  });
});

describe('sales on other sites', () => {
  const contract = { id: '1', price: 1234, item: { asset_id: '9', market_hash_name: 'AK-47 | Redline (Field-Tested)', icon_url: 'abc' } };
  it('follows a CSFloat sale through its steps', () => {
    const sale = (x: object) => csfloatSale({ id: 't', state: 'pending', contract_id: '1', contract, ...x });
    expect(sale({ state: 'queued' })).toMatchObject({ step: 0, wait: 'accept', priceCents: 1234 });
    // Go sends its zero date for "not set".
    expect(sale({ trade_protection_ends_at: '0001-01-01T00:00:00Z' })).toMatchObject({ step: 1, wait: 'send' });
    expect(sale({ steam_offer: { state: 2, sent_at: '2026-12-20T10:00:00Z' } })).toMatchObject({ step: 2, wait: 'buyer' });
    expect(sale({ steam_offer: { state: 3 }, trade_protection_ends_at: '2026-12-27T10:00:00Z' })).toMatchObject({ step: 3, wait: 'protection', until: Date.UTC(2026, 11, 27, 10) });
  });
  it('follows a DMarket sale, and names it from what the browser remembers', () => {
    const d = { dealId: 'd', assetId: '0:111:9:730', amountCents: '500' };
    expect(dmarketSale({ ...d, phase: 'AWAITING_SELLER_ACCEPT', sellerAcceptDeadlineTime: '2026-12-25T20:00:00Z' }, { 9: { name: 'AK', image: 'x' } }))
      .toMatchObject({ name: 'AK', image: 'x', step: 0, wait: 'accept', priceCents: 500, until: Date.UTC(2026, 11, 25, 20) });
    expect(dmarketSale({ ...d, phase: 'COMMITTED', nextAction: 'SELLER_CONFIRM_TRADE' }, {})).toMatchObject({ name: null, step: 1, wait: 'confirm' });
    expect(dmarketSale({ ...d, phase: 'FROZEN', frozenFrom: 'AWAITING_TRADE' }, {})).toMatchObject({ step: 2, wait: 'site' });
  });
});
