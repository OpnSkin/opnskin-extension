/**
 * What an inventory is worth, for someone else's profile or the other side
 * of a trade: the same numbers the owner's inventory page shows, computed
 * from one shared Steam read (steam-inventory) and the price cache.
 */

import type { InventorySummary } from './messages';
import { loadSteamInventory } from './steam-inventory';
import { getPrices } from './price-cache';
import type { PriceSource } from './settings';

const TOP = 3;

export async function getInventorySummary(steamId: string, appId: number, source: PriceSource, topN = TOP, extra: Record<string, number> = {}): Promise<InventorySummary> {
  // extra: items the inventory read leaves out (own trade-protected ones), by name.
  const inv = await loadSteamInventory(steamId, appId);
  const empty: InventorySummary = { status: inv.status, count: 0, total: 0, priced: 0, value: 0, tradableValue: 0, top: [], at: inv.at };
  if (inv.status !== 'ok') return empty;

  const names = Array.from(new Set([...inv.items.map((i) => i.n), ...Object.keys(extra)]));
  const prices = names.length > 0 ? await getPrices(appId, names) : {};
  const pick = (name: string): number | null => {
    const e = prices[name];
    if (!e) return null;
    return source === 'steam' ? (e.s ?? e.c ?? null) : (e.c ?? e.s ?? null);
  };

  let value = 0;
  let tradableValue = 0;
  let priced = 0;
  const byName = new Map<string, { price: number; count: number }>();
  for (const it of inv.items) {
    const p = pick(it.n);
    if (p === null) continue;
    priced++;
    value += p;
    if (it.t) tradableValue += p;
    const agg = byName.get(it.n) ?? { price: p, count: 0 };
    agg.count++;
    byName.set(it.n, agg);
  }
  let extraCount = 0;
  for (const [name, count] of Object.entries(extra)) {
    extraCount += count;
    const p = pick(name);
    if (p === null) continue;
    priced += count;
    value += p * count;
    const agg = byName.get(name) ?? { price: p, count: 0 };
    agg.count += count;
    byName.set(name, agg);
  }
  const top = Array.from(byName.entries())
    .map(([name, { price, count }]) => ({ name, price, count }))
    .sort((a, b) => b.price - a.price)
    .slice(0, topN);

  return {
    status: 'ok',
    count: inv.items.length + extraCount,
    total: inv.total + extraCount,
    priced,
    value: Math.round(value * 100) / 100,
    tradableValue: Math.round(tradableValue * 100) / 100,
    top,
    at: inv.at,
  };
}
