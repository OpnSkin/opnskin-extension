/**
 * The seller's sales underway on the other sites, for the panel's one trades
 * list. Accepting and sending stay with the seller, on the site and on Steam.
 */
import { loadSteamInventory } from '../core/steam-inventory';
import { browserSteamId } from '../core/value-recorder';
import type { MarketSale } from './adapter';
import type { Market } from './keys';
import { rememberItems, rememberSales } from './market-memory';
import { connectedApis } from './registry';
import { reportSentTrades } from './report-sent';

export interface MarketSales {
  sales: MarketSale[];
  /** Sites that did not answer. */
  failed: Market[];
}

export async function openMarketSales(): Promise<MarketSales> {
  const apis = await connectedApis();
  const out: MarketSales = { sales: [], failed: [] };
  await Promise.all([...apis].map(async ([market, api]) => {
    try {
      out.sales.push(...(await api.openSales({ stuck: true })));
    } catch (e) {
      console.warn('[OPNSKIN] sales not read:', market, (e as Error)?.message);
      out.failed.push(market);
    }
  }));
  out.sales = await reportSentTrades(out.sales, apis);

  // Sold before the extension knew the item: its name is still in the inventory until it is sent.
  if (out.sales.some((s) => !s.name && s.asset)) {
    const steamId = await browserSteamId();
    const inv = steamId ? await loadSteamInventory(steamId, 730).catch(() => null) : null;
    const names = new Map(inv?.status === 'ok' ? inv.items.map((i) => [i.a, i.n]) : []);
    for (const s of out.sales) if (!s.name && s.asset) s.name = names.get(s.asset) ?? null;
  }
  const named = out.sales.filter((s): s is MarketSale & { asset: string; name: string } => !!s.asset && !!s.name);
  await rememberItems(Object.fromEntries(named.map((s) => [s.asset, { name: s.name, image: s.image }])));
  await rememberSales(named.map((s) => ({ at: Date.now(), asset: s.asset, name: s.name, market: s.market, ...(s.priceCents > 0 ? { priceCents: s.priceCents } : {}) })));
  return out;
}
