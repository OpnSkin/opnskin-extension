/**
 * What the extension remembers, in this browser only, about items sold on
 * another site: DMarket's deals carry no name nor picture, and once an
 * item has left the inventory nothing else tells where it was sold.
 */
import type { Market } from './keys';

const ITEMS_KEY = 'opnskin_market_items';
const SALES_KEY = 'opnskin_market_sales';
const ITEMS_MAX = 400;
const SALES_MAX = 200;

export interface RememberedItem {
  name: string;
  image: string | null;
}

export interface RememberedSale {
  /** ms: when the sale was first seen. */
  at: number;
  asset: string;
  name: string;
  market: Market;
  /** What it sold for there (USD cents); absent when the site did not say. */
  priceCents?: number;
}

async function read<T>(key: string, empty: T): Promise<T> {
  return ((await chrome.storage.local.get(key))[key] as T | undefined) ?? empty;
}

/** By Steam asset id. */
export async function rememberedItems(): Promise<Record<string, RememberedItem>> {
  return read(ITEMS_KEY, {});
}

export async function rememberItems(items: Record<string, RememberedItem>): Promise<void> {
  const all = await rememberedItems();
  const fresh = Object.entries(items).filter(([a, i]) => i.name && i.name !== a && (all[a]?.name !== i.name || (!all[a]?.image && i.image)));
  if (!fresh.length) return;
  for (const [asset, item] of fresh) {
    delete all[asset]; // back at the end: the oldest go first
    all[asset] = item;
  }
  await chrome.storage.local.set({ [ITEMS_KEY]: Object.fromEntries(Object.entries(all).slice(-ITEMS_MAX)) });
}

export async function rememberedSales(): Promise<RememberedSale[]> {
  return read(SALES_KEY, []);
}

export async function rememberSales(sales: RememberedSale[]): Promise<void> {
  const all = await rememberedSales();
  const known = new Set(all.map((s) => `${s.market}:${s.asset}`));
  // A sale first seen without its price gets it when the site says.
  const priced = new Map(sales.filter((s) => s.priceCents).map((s) => [`${s.market}:${s.asset}`, s.priceCents]));
  const late = all.filter((s) => !s.priceCents && priced.has(`${s.market}:${s.asset}`));
  for (const s of late) s.priceCents = priced.get(`${s.market}:${s.asset}`);
  const fresh = sales.filter((s) => s.name && !known.has(`${s.market}:${s.asset}`));
  if (fresh.length || late.length) await chrome.storage.local.set({ [SALES_KEY]: [...all, ...fresh].slice(-SALES_MAX) });
}
