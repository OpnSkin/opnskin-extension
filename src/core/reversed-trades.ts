/**
 * Trades that were reversed (Steam's 7-day trade protection, Steam Support):
 * the items went back, so they are neither a sale nor a purchase. Steam's
 * inventory history only shows an item leaving, then one coming in; its trade
 * history says which trades were undone. Read here, kept in this browser.
 */
import { fetchReversedTrades } from '../steam/trade-history';
import type { InventoryMove, MoveSide } from './moves';
import { browserSteamId } from './value-recorder';
import type { ValueNote } from './value-recorder';

export interface ReversedTrade {
  /** When the trade was made (ms). */
  at: number;
  appId: number;
  /** Market hash names, one entry per item. */
  given: string[];
  received: string[];
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const KEY = 'opnskin_reversed_trades';
const EVERY_MS = 10 * 60_000;
/** Steam's history gives the minute, its trade history the second. */
const SAME_MS = 3 * 60_000;
/** Trade protection lasts seven days; the items are back within it. */
const RETURN_MS = 8 * DAY_MS;
/** Two readings of the inventory are rarely further apart: how long before the trade a change can be dated. */
const READING_GAP_MS = 3 * DAY_MS;

/** The reversed trades of the last 90 days; the last known ones when Steam does not answer. */
export async function reversedTrades(): Promise<ReversedTrade[]> {
  const steamId = await browserSteamId();
  if (!steamId) return [];
  const kept = (await chrome.storage.local.get(KEY))[KEY] as { steamId: string; at: number; trades: ReversedTrade[] } | undefined;
  const mine = kept?.steamId === steamId ? kept : undefined;
  if (mine && Date.now() - mine.at < EVERY_MS) return mine.trades;
  try {
    const trades = await fetchReversedTrades(Date.now() - 98 * DAY_MS);
    await chrome.storage.local.set({ [KEY]: { steamId, at: Date.now(), trades } });
    return trades;
  } catch {
    return mine?.trades ?? [];
  }
}

const round = (n: number) => Math.round(n * 100) / 100;
type Way = 'out' | 'in';

/** What is left of a move, retyped; null when nothing is. */
function settle(move: InventoryMove): InventoryMove | null {
  const { out, in: into } = move;
  if (!out.count && !into.count) return null;
  return { ...move, type: move.type === 'opened' ? 'opened' : !into.count ? 'sale' : !out.count ? 'buy' : 'trade' };
}

/** One item taken off a side; null when it is not there. */
function takeOne(side: MoveSide, name: string): { side: MoveSide; price: number; image: string | null } | null {
  const item = side.items.find((i) => i.name === name && i.count > 0);
  if (!item) return null;
  const items = side.items.flatMap((i) => (i !== item ? [i] : i.count > 1 ? [{ ...i, count: i.count - 1 }] : []));
  return { side: { items, count: side.count - 1, value: round(side.value - item.price) }, price: item.price, image: item.image };
}

/** The items of a trade as one side. */
function sideOf(found: Array<{ name: string; price: number; image: string | null }>): MoveSide {
  const items: MoveSide['items'] = [];
  for (const f of found) {
    const same = items.find((i) => i.name === f.name);
    if (same) same.count++;
    else items.push({ name: f.name, count: 1, price: f.price, image: f.image });
  }
  return { items, count: found.length, value: round(found.reduce((s, f) => s + f.price, 0)) };
}

/**
 * The moves with each reversed trade told once, as such, and the value as if
 * the items had never moved. Item by item: Steam does not always write the
 * return in the inventory history. The item is then only seen back between two
 * readings, dated at the earlier one (which can be before the trade), or not
 * at all when the readings started later.
 */
export function withoutReversed(moves: InventoryMove[], notes: ValueNote[], reversed: ReversedTrade[]): { moves: InventoryMove[]; notes: ValueNote[] } {
  if (!reversed.length || !notes.length) return { moves, notes };
  const from = notes[0].t;
  const list = [...moves];
  /** What the drawn value loses (−) or gains (+) before a moment: its end is the real value and stays. */
  const before: Array<{ at: number; value: number }> = [];
  const rows: InventoryMove[] = [];

  /** Takes the item off the move closest to the trade that fits. */
  const take = (way: Way, name: string, near: number, fits: (m: InventoryMove) => boolean) => {
    const index = list
      .map((m, i) => ({ m, i }))
      .filter(({ m }) => fits(m) && m[way].items.some((x) => x.name === name))
      .sort((a, b) => Math.abs(a.m.at - near) - Math.abs(b.m.at - near))[0]?.i;
    if (index === undefined) return null;
    const move = list[index];
    const one = takeOne(move[way], name);
    if (!one) return null;
    list[index] = { ...move, [way]: one.side };
    return { at: move.at, price: one.price, image: one.image };
  };

  for (const r of [...reversed].sort((a, b) => a.at - b.at)) {
    const older = r.at < from;
    const undo = (names: string[], away: Way, home: Way) => names.flatMap((name) => {
      const went = older ? null : take(away, name, r.at, (m) => m.exact && Math.abs(m.at - r.at) <= SAME_MS)
        ?? take(away, name, r.at, (m) => !m.exact && m.at <= r.at && m.at >= r.at - READING_GAP_MS);
      if (!went && !older) return [];
      const back = take(home, name, r.at, (m) => m.exact && m.at > r.at && m.at <= r.at + RETURN_MS)
        ?? take(home, name, r.at, (m) => !m.exact && m.at >= r.at - READING_GAP_MS && m.at <= r.at + RETURN_MS);
      if (!went && !back) return [];
      const sign = away === 'out' ? 1 : -1;
      if (went) before.push({ at: went.at, value: -sign * went.price });
      if (back) before.push({ at: back.at, value: sign * (went ?? back).price });
      return [{ name, price: (went ?? back)!.price, image: (went ?? back)!.image, at: older ? back!.at : r.at }];
    });
    const given = undo(r.given, 'out', 'in');
    const received = undo(r.received, 'in', 'out');
    const all = [...given, ...received];
    if (all.length) rows.push({ key: `${r.at}:reversed`, at: all[0].at, exact: !older, type: 'reversed', out: sideOf(given), in: sideOf(received), opnskin: null, note: null });
  }
  if (!rows.length) return { moves, notes };
  return {
    moves: [...list.flatMap((m) => (moves.includes(m) ? m : settle(m) ?? [])), ...rows].sort((a, b) => b.at - a.at),
    // A point carries the value at the last instant of its hour.
    notes: notes.map((n) => ({ ...n, v: n.v + before.reduce((s, b) => s + (n.t + HOUR_MS <= b.at ? b.value : 0), 0) })),
  };
}
