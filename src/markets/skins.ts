/**
 * Skins.com's trading API with the seller's own key (keys.ts): listings and
 * sales underway. "Deposit" is their word for a listing; the item stays in
 * the seller's Steam inventory until the seller sends it to the buyer.
 *
 * Contract: their published OpenAPI (https://trading-api.skins.com/openapi.json,
 * read 2026-12-25). Bearer key, USD cents, CS2 only, 120 requests a minute.
 *
 * Two particularities:
 * - They may put a new listing in a short auction first, starting at its price.
 *   With a bid it can no longer be cancelled: a bid counts as a sale here.
 * - The seller sends the Steam offer by hand, then the site is told it was
 *   sent (report-sent.ts does that once Steam shows the offer).
 */
import { currentFrom, steamImage, type MarketApi, type MarketSale, type SaleWait, type SiteListing } from './adapter';
import { marketRequest, MarketError } from './http';
import { partnerSteamId, tradePartner } from './trade-link';

const BASE = 'https://trading-api.skins.com';
const PAGE = 100;
const MAX_PAGES = 20;
/** Publishing is asynchronous when no listing id comes back at once: asked again after these waits (ms). */
const PUBLISH_WAITS = [500, 1000, 2000, 3000];

interface Deposit {
  id: number;
  asset_id: number;
  market_name: string;
  coin_value: number;
  status: 'processing' | 'active' | 'in_auction' | 'matched' | 'sold' | 'failed' | 'canceled' | 'delisted';
}

export interface SkinsTrade {
  id: number;
  item_id: number;
  total_value: number;
  status: number;
  item: { asset_id: number | null; market_name: string; icon_url?: string };
  metadata: { expires_at: number | null; trade_url?: string | null };
}

interface AuctionItem {
  id: number;
  icon_url?: string;
  auction_number_of_bids: number;
  auction_highest_bid: number | null;
  auction_ends_at: number | null;
}

const refusal = (data: unknown) => {
  const d = (data ?? {}) as { message?: string; data?: { error_key?: string | null } };
  return { message: d.message, code: d.data?.error_key ?? undefined };
};

const call = <T>(apiKey: string, method: string, path: string, body?: object): Promise<T> =>
  marketRequest<T>('skins', { method, url: `${BASE}${path}`, headers: { Authorization: `Bearer ${apiKey}` }, body: body && JSON.stringify(body), refusal });

/** Every page of a list, or null when there are more pages than we read. */
async function pages<T>(apiKey: string, path: string, query: Record<string, string>): Promise<T[] | null> {
  const out: T[] = [];
  let before: number | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({ ...query, per_page: String(PAGE), ...(before ? { before_id: String(before) } : {}) });
    const r: { data: T[]; next_cursor: number | null } = await call(apiKey, 'GET', `${path}?${q}`);
    out.push(...r.data);
    if (!r.next_cursor) return out;
    before = r.next_cursor;
  }
  return null;
}

const deposits = (apiKey: string) => pages<Deposit>(apiKey, '/trading/deposits', { active: 'true' });

/** Their trade statuses: the step it is at, and what it waits for. */
const TRADE: Record<number, [step: number, wait: SaleWait]> = {
  0: [1, 'send'],
  2: [1, 'send'],
  4: [1, 'confirm'],
  5: [2, 'buyer'],
  13: [3, 'protection'],
};

export function skinsSale(t: SkinsTrade): MarketSale {
  const [step, wait] = TRADE[t.status] ?? [1, 'site'];
  const tradeUrl = t.metadata.trade_url;
  return {
    id: String(t.id),
    market: 'skins',
    listingId: String(t.item_id),
    asset: t.item.asset_id ? String(t.item.asset_id) : null,
    name: t.item.market_name,
    image: steamImage(t.item.icon_url),
    priceCents: t.total_value,
    step,
    wait,
    until: t.metadata.expires_at ? t.metadata.expires_at * 1000 : null,
    ...(wait === 'send' && tradeUrl && tradePartner(tradeUrl) ? { sendTo: { tradeUrl, ref: String(t.item_id) } } : {}),
  };
}

/** Auctions with a bid: the item is committed, though its trade does not exist yet. */
async function bidOn(apiKey: string): Promise<MarketSale[]> {
  const mine = new Map(((await deposits(apiKey)) ?? []).filter((d) => d.status === 'in_auction').map((d) => [d.id, d]));
  if (!mine.size) return [];
  const sales: MarketSale[] = [];
  let cursor = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({ auction: 'yes', instant: 'no', per_page: '500', ...(cursor ? { cursor } : {}) });
    const r = await call<{ data: AuctionItem[]; next_cursor: string | null }>(apiKey, 'GET', `/trading/items?${q}`);
    for (const a of r.data) {
      const d = mine.get(a.id);
      if (!d || !(a.auction_number_of_bids > 0)) continue;
      sales.push({
        id: `auction-${d.id}`,
        market: 'skins',
        listingId: String(d.id),
        asset: String(d.asset_id),
        name: d.market_name,
        image: steamImage(a.icon_url),
        priceCents: a.auction_highest_bid ?? d.coin_value,
        step: 0,
        wait: 'site',
        until: a.auction_ends_at ? a.auction_ends_at * 1000 : null,
      });
    }
    if (!r.next_cursor) break;
    cursor = r.next_cursor;
  }
  return sales;
}

async function publish(apiKey: string, asset: string, priceCents: number): Promise<{ id: string }> {
  const r = await call<{ data: Array<{ deposit_id: number | null; tracking_code: string }> }>(
    apiKey, 'POST', '/trading/deposit', { items: [{ asset_id: asset, coin_value: Math.round(priceCents) }] },
  );
  const sent = r.data[0];
  if (!sent) throw new MarketError('Skins.com did not take the item', 400);
  if (sent.deposit_id) return { id: String(sent.deposit_id) };
  for (const wait of PUBLISH_WAITS) {
    await new Promise((done) => setTimeout(done, wait));
    const { data } = await call<{ data: { status: string; error: string | null; deposit_id: number | null } }>(
      apiKey, 'GET', `/trading/deposit/status/${encodeURIComponent(sent.tracking_code)}`,
    );
    if (data.deposit_id) return { id: String(data.deposit_id) };
    if (data.status === 'failed') throw new MarketError(data.error ?? 'Skins.com refused the item', 400);
  }
  // It may still appear: the next sweep takes it in like a hand-made listing.
  throw new MarketError('Skins.com is still publishing it', 202, 'STILL_PUBLISHING');
}

const OFF_SALE = new Set<Deposit['status']>(['canceled', 'delisted', 'failed']);

async function isOffSale(apiKey: string, id: string): Promise<boolean> {
  try {
    const { data } = await call<{ data: Deposit }>(apiKey, 'GET', `/trading/deposit/${encodeURIComponent(id)}`);
    return OFF_SALE.has(data.status);
  } catch (e) {
    return e instanceof MarketError && e.status === 404;
  }
}

export function skinsApi(apiKey: string): MarketApi {
  const listings = async (): Promise<SiteListing[] | null> =>
    (await deposits(apiKey))?.map((d) => ({
      id: String(d.id),
      asset: String(d.asset_id),
      priceCents: d.coin_value,
      forSale: d.status === 'active' || d.status === 'in_auction',
      name: d.market_name,
    })) ?? null;

  return {
    // The settings, not the profile: the profile carries the balance, which is never read.
    account: async () => {
      const { data } = await call<{ data: { trade_url: string | null } }>(apiKey, 'GET', '/trading/user/settings');
      return { name: 'Skins.com', steamId: partnerSteamId(data.trade_url) };
    },
    list: (asset, cents) => publish(apiKey, asset, cents),
    reprice: async (id, cents) => {
      await call(apiKey, 'PATCH', `/trading/deposit/${encodeURIComponent(id)}`, { coin_value: Math.round(cents) });
      return { id };
    },
    delist: async (id) => {
      try {
        await call(apiKey, 'POST', `/trading/deposit/${encodeURIComponent(id)}/cancel`);
      } catch (e) {
        if (!(e instanceof MarketError) || (e.status !== 400 && e.status !== 404)) throw e;
        // "No cancellable deposit": already off sale is fine, bought or bid on is not.
        if (!(await isOffSale(apiKey, id))) throw e;
      }
    },
    listings,
    current: async (followed) => currentFrom(await listings().catch(() => null), followed),
    openSales: async () => {
      const [trades, bids] = await Promise.all([
        pages<{ data: SkinsTrade }>(apiKey, '/trading/trades', { active: 'true', type: 'deposit' }),
        bidOn(apiKey),
      ]);
      return [...(trades ?? []).map((t) => skinsSale(t.data)), ...bids];
    },
    reportSent: async (ref) => {
      await call(apiKey, 'POST', `/trading/deposit/${encodeURIComponent(ref)}/sent`);
    },
  };
}
