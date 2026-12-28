/**
 * What every marketplace wired for cross-listing can do, with the seller's own
 * key already in hand. One implementation per site, chosen in registry.ts:
 * the rest of the extension never asks which site it is talking to.
 */
import type { Market } from './keys';

/** One of the seller's listings on a site. */
export interface SiteListing {
  /** What a new price or a removal is addressed to. */
  id: string;
  /** Steam asset id, null when the site's answer does not carry it. */
  asset: string | null;
  /** USD cents, null when unknown. */
  priceCents: number | null;
  /** False once it has a buyer, or while the site is still publishing it. */
  forSale: boolean;
  name?: string | null;
  image?: string | null;
}

/** A followed listing as the site has it now. */
export type ListingNow = { gone: true } | { gone: false; id: string; priceCents: number | null };

/** What the sale waits for. */
export type SaleWait = 'accept' | 'send' | 'confirm' | 'buyer' | 'protection' | 'site';

export interface MarketSale {
  id: string;
  market: Market;
  /** The listing it came from, when the site says so. */
  listingId?: string;
  asset: string | null;
  name: string | null;
  image: string | null;
  /** USD cents: what the buyer paid (White.Market gives the seller's net instead). */
  priceCents: number;
  /** 0 paid, 1 accepted, 2 sent, 3 protected (as Trades.tsx). */
  step: number;
  wait: SaleWait;
  /** ms: the deadline of that wait, or the end of the protection. */
  until: number | null;
  /**
   * On sites where the seller sends the Steam offer by hand: the buyer's trade
   * link, and what telling the site about it is addressed to (report-sent.ts).
   */
  sendTo?: { tradeUrl: string; ref: string };
}

export interface MarketApi {
  /** Checks the key: the account's name, and its Steam account. */
  account(): Promise<{ name: string; steamId: string | null }>;
  list(steamAssetId: string, priceCents: number): Promise<{ id: string }>;
  /** A site may answer a new listing id. */
  reprice(id: string, priceCents: number): Promise<{ id: string }>;
  /** A listing already gone is not an error. */
  delist(id: string): Promise<void>;
  /** Every listing of the seller, or null when the site did not answer in full. */
  listings(steamId: string): Promise<SiteListing[] | null>;
  /** The followed listings now, by asset. One left out: nothing can be concluded. */
  current(followed: Array<{ asset: string; id: string }>): Promise<Map<string, ListingNow>>;
  /** Sales underway: the item is committed there. `stuck` adds the ones the site has frozen. */
  openSales(o?: { stuck?: boolean }): Promise<MarketSale[]>;
  /** Tells the site the seller sent the Steam offer (only sites with `sendTo`). */
  reportSent?(ref: string, steamOfferId: string): Promise<void>;
}

/** `current()` for the sites that answer all listings at once. */
export function currentFrom(listings: SiteListing[] | null, followed: Array<{ asset: string; id: string }>): Map<string, ListingNow> {
  const now = new Map<string, ListingNow>();
  if (!listings) return now;
  const byId = new Map(listings.map((l) => [l.id, l]));
  const byAsset = new Map(listings.filter((l) => l.asset).map((l) => [l.asset!, l]));
  // Listings whose assets cannot be read: a missing one may be there under a new id.
  const readable = !listings.length || byAsset.size > 0;
  for (const { asset, id } of followed) {
    const hit = byId.get(id) ?? byAsset.get(asset);
    if (hit) now.set(asset, { gone: false, id: hit.id, priceCents: hit.priceCents });
    else if (readable) now.set(asset, { gone: true });
  }
  return now;
}

/** A Steam picture from its hash or full address. */
export function steamImage(icon: string | null | undefined): string | null {
  if (!icon) return null;
  return /^https?:/.test(icon) ? icon : `https://community.cloudflare.steamstatic.com/economy/image/${icon}/96fx96f`;
}
