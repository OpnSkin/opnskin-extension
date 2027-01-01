/**
 * The cheapest listing of an item on the other sites, as OpnSkin's server last
 * read it (a few hours old at most). Only item names are asked, without an
 * account: the seller's own keys are never used to compare prices.
 */
import { SITE_URL } from '../config';
import type { Market } from './keys';

/** p: price in EUR cents, q: how many are on sale (null when unknown). */
export type MarketPrices = Partial<Record<Market, { p: number; q: number | null }>>;
export type MarketPriceMap = Record<string, MarketPrices | null>;

const CHUNK = 100;

export async function fetchMarketPrices(names: string[]): Promise<MarketPriceMap> {
  const unique = [...new Set(names)];
  const chunks = Array.from({ length: Math.ceil(unique.length / CHUNK) }, (_, i) => unique.slice(i * CHUNK, (i + 1) * CHUNK));
  const answers = await Promise.all(
    chunks.map(async (chunk) => {
      const res = await fetch(`${SITE_URL}/api/extension/market-prices?${new URLSearchParams(chunk.map((n) => ['n', n]))}`, { credentials: 'omit' });
      if (!res.ok) throw new Error(`market prices HTTP ${res.status}`);
      return ((await res.json()) as { prices?: MarketPriceMap }).prices ?? {};
    }),
  );
  return Object.assign({}, ...answers);
}

/**
 * What the seller pays each site on a sale, in %. Only what is settled: DMarket
 * charges 2 to 10 % depending on the item and Skins.com publishes no rate, so
 * no net is shown there. White.Market: its FAQ. CSFloat: its fee announcement.
 */
export const MARKET_FEE_PCT: Partial<Record<Market, number>> = { csfloat: 2, whitemarket: 5 };

/** How the prices on the other sites are chosen: OpnSkin's, one cent under the cheapest there, or the seller's own. */
export type PriceMode = 'same' | 'low' | 'free';

/** One cent under the cheapest there, in USD cents. */
export const undercut = (cheapestEurCents: number, usdPerEur: number): number => Math.max(1, Math.round(cheapestEurCents * usdPerEur) - 1);

/** The highest OpnSkin price (EUR) that is not above a price in USD cents elsewhere. */
export function opnskinPriceUnder(usdCents: number, usdPerEur: number): number {
  let cents = Math.floor(usdCents / usdPerEur);
  while (cents > 1 && Math.ceil((cents / 100) * usdPerEur * 100) > usdCents) cents--;
  return Math.max(1, cents) / 100;
}
