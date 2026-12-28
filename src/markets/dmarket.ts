/**
 * DMarket's trading API with the seller's own keys (keys.ts), for
 * cross-listing: P2P offers only. A P2P offer leaves the item in the
 * seller's Steam inventory (a regular DMarket offer would move it to
 * DMarket's bot, and it could no longer sell on OpnSkin).
 *
 * A P2P sale on DMarket is accepted and its Steam trade confirmed by the
 * seller on DMarket (their site or their own extension): this extension never
 * does it, it only watches the deals to take the item off everywhere else.
 *
 * Contract read from DMarket's trading API reference and reference clients
 * (2026-11-30): base https://api.dmarket.com, CS2 = gameId "a8db", prices in
 * USD cents.
 */
import { dmarketHeaders } from './dmarket-sign';
import { marketRequest, MarketError } from './http';

const BASE = 'https://api.dmarket.com';
const CS2 = 'a8db';

interface Keys {
  publicKey: string;
  secretKey: string;
}

async function call<T>(keys: Keys, method: 'GET' | 'POST', pathWithQuery: string, body?: object): Promise<T> {
  const text = body ? JSON.stringify(body) : '';
  const headers = await dmarketHeaders(keys.publicKey, keys.secretKey, method, pathWithQuery, text);
  return marketRequest<T>('dmarket', { method, url: `${BASE}${pathWithQuery}`, headers, body: text || undefined, refusal });
}

const refusal = (data: unknown) => {
  const d = (data ?? {}) as { message?: string; error?: string; code?: string };
  return { message: d.message ?? d.error, code: d.code };
};

export async function dmarketAccount(keys: Keys): Promise<{ name: string; steamId: string | null }> {
  const u = await call<{ username?: string; steamAccount?: { steamId?: string } }>(keys, 'GET', '/account/v1/user');
  return { name: u?.username ?? 'DMarket', steamId: u?.steamAccount?.steamId ?? null };
}

interface InventoryItem {
  attributes?: { id?: string; steamAssetId?: string; title?: string; tradable?: boolean; sellUnavailable?: boolean };
  inMarket?: boolean;
}

/** DMarket's id for a Steam asset of the seller (the P2P asset id), or null when DMarket does not list it. */
export async function dmarketAssetId(keys: Keys, steamAssetId: string): Promise<string | null> {
  let cursor = '';
  for (let page = 0; page < 20; page++) {
    const q = new URLSearchParams({ gameId: CS2, limit: '100' });
    if (cursor) q.set('cursor', cursor);
    const r = await call<{ items?: InventoryItem[]; cursor?: string }>(keys, 'GET', `/marketplace-api/v2/user/inventory?${q}`);
    const hit = (r.items ?? []).find((i) => i.attributes?.steamAssetId === steamAssetId);
    if (hit?.attributes?.id) return hit.attributes.sellUnavailable ? null : hit.attributes.id;
    if (!r.cursor || !(r.items ?? []).length) return null;
    cursor = r.cursor;
  }
  return null;
}

export async function dmarketList(keys: Keys, assetId: string, priceCents: number): Promise<{ offerId: string }> {
  const r = await call<{ offers?: Array<{ id: string; assetId: string }>; failed?: Array<{ message?: string; code?: string; reasonCode?: string }> }>(
    keys, 'POST', '/marketplace-api/v2/offers:batchCreate',
    { requests: [{ assetId, priceCents: Math.round(priceCents), offerType: 'p2p' }] },
  );
  const ok = r.offers?.[0];
  if (!ok?.id) {
    // reasonCode says why a P2P listing was refused (SELLER_NOT_TRADABLE, CLIENT_OFFLINE…); message is a vague "listing not eligible".
    const f = r.failed?.[0];
    throw new MarketError(f?.message ?? 'DMarket refused the offer', 400, f?.reasonCode || f?.code);
  }
  // P2P or nothing: an offer DMarket did not take as P2P would sell through its
  // bots, the item leaving the Steam inventory OpnSkin sells from. Read back;
  // anything not confirmed P2P is removed at once.
  // A new offer can take a moment to show in the seller's list: read up to
  // three times over ~5 s before concluding.
  let type: string | null = null;
  for (const wait of [800, 1700, 2500]) {
    await new Promise((r) => setTimeout(r, wait));
    type = await dmarketOfferType(keys, ok.id).catch(() => null);
    if (type) break;
  }
  if (type !== 'p2p') {
    await dmarketDelist(keys, ok.id).catch(() => {});
    throw new MarketError(type ? `DMarket listed it as "${type}", not P2P: removed` : 'DMarket did not confirm a P2P offer: removed', 400);
  }
  return { offerId: ok.id };
}

/** An active offer's type as DMarket reports it ("p2p" or "dmarket"), or null when it is not found. */
export async function dmarketOfferType(keys: Keys, offerId: string): Promise<string | null> {
  let cursor = '';
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ gameId: CS2, limit: '100', orderBy: 'createdAt', orderDir: 'desc' });
    if (cursor) q.set('cursor', cursor);
    const r = await call<{ items?: any[]; objects?: any[]; cursor?: string }>(keys, 'GET', `/marketplace-api/v2/user/offers?${q}`);
    const list = r.items ?? r.objects ?? [];
    // Field names as documented, and the variants DMarket uses elsewhere.
    const idOf = (o: any) => o?.offerId ?? o?.offer?.id ?? o?.id ?? o?.extra?.offerId;
    const typeOf = (o: any) => o?.offerType ?? o?.offer?.offerType ?? o?.type ?? o?.extra?.offerType ?? null;
    const hit = list.find((o) => idOf(o) === offerId);
    if (hit) return typeOf(hit) ? String(typeOf(hit)).toLowerCase() : 'unknown';
    if (!r.cursor || !list.length) return null;
    cursor = r.cursor;
  }
  return null;
}

export interface DmarketActiveOffer {
  offerId: string;
  steamAssetId: string | null;
  priceCents: number | null;
  title?: string | null;
  image?: string | null;
}

/** The Steam asset id in an offer or inventory entry: a field, or "instance:class:asset:app". */
function steamAssetOf(o: any): string | null {
  const direct = o?.attributes?.steamAssetId ?? o?.steamAssetId ?? o?.asset?.steamAssetId;
  if (typeof direct === 'string' && /^\d+$/.test(direct)) return direct;
  for (const v of [o?.assetId, o?.attributes?.id, o?.attributes?.inGameAssetId, o?.asset?.id]) {
    const parts = typeof v === 'string' ? v.split(':') : [];
    if (parts.length === 4 && /^\d+$/.test(parts[2])) return parts[2];
  }
  return null;
}

/**
 * Every active offer of the seller, with its Steam asset and price, or null
 * when DMarket did not answer in full (nothing is concluded from a partial read).
 */
export async function dmarketActiveOffers(keys: Keys): Promise<DmarketActiveOffer[] | null> {
  const out: DmarketActiveOffer[] = [];
  let cursor = '';
  for (let page = 0; page < 20; page++) {
    const q = new URLSearchParams({ gameId: CS2, limit: '100' });
    if (cursor) q.set('cursor', cursor);
    const r = await call<{ items?: any[]; objects?: any[]; cursor?: string }>(keys, 'GET', `/marketplace-api/v2/user/offers?${q}`);
    const list = r.items ?? r.objects ?? [];
    for (const o of list) {
      const offerId = o?.offerId ?? o?.offer?.id ?? o?.id;
      if (typeof offerId !== 'string') continue;
      const raw = o?.priceCents ?? o?.price?.amount ?? o?.offer?.price?.amount;
      const cents = raw == null ? null : Number(raw);
      const title = o?.title ?? o?.attributes?.title ?? o?.attributes?.name ?? null;
      const image = o?.image ?? o?.attributes?.image ?? null;
      out.push({ offerId, steamAssetId: steamAssetOf(o), priceCents: Number.isFinite(cents) ? cents : null, title, image });
    }
    if (!r.cursor || !list.length) return out;
    cursor = r.cursor;
  }
  return null; // more pages than we read: not a complete picture
}

/** A P2P reprice answers a new offer id. */
export async function dmarketReprice(keys: Keys, offerId: string, priceCents: number): Promise<{ offerId: string }> {
  const r = await call<{ offers?: Array<{ id: string }>; failed?: Array<{ message?: string }> }>(
    keys, 'POST', '/marketplace-api/v2/offers:batchUpdate', { requests: [{ offerId, priceCents: Math.round(priceCents) }] },
  );
  if (!r.offers?.[0]?.id) throw new MarketError(r.failed?.[0]?.message ?? 'DMarket refused the new price', 400);
  return { offerId: r.offers[0].id };
}

export async function dmarketDelist(keys: Keys, offerId: string): Promise<void> {
  const r = await call<{ failed?: Array<{ message?: string; code?: string }> }>(
    keys, 'POST', '/marketplace-api/v2/offers:batchDelete', { requests: [{ offerId }] },
  );
  const f = r.failed?.[0];
  // Already gone (sold, or removed by hand on DMarket): nothing left to remove.
  if (f && !/not\s*found|does not exist/i.test(f.message ?? '')) throw new MarketError(f.message ?? 'DMarket refused to remove the offer', 400, f.code);
}

export interface DmarketDeal {
  dealId?: string;
  phase?: string;
  assetId?: string;
  steamAssetId?: string;
  offerId?: string;
  amountCents?: string;
  nextAction?: string;
  /** The phase a FROZEN deal stopped in. */
  frozenFrom?: string;
  sellerAcceptDeadlineTime?: string;
  offerCreateDeadlineTime?: string;
  buyerAcceptDeadlineTime?: string;
  protectionEndTime?: string;
  [k: string]: unknown;
}

/** P2P deals where the seller has a buyer: the item is committed there. */
export async function dmarketOpenDeals(keys: Keys, alsoPhases: string[] = []): Promise<DmarketDeal[]> {
  const q = new URLSearchParams({ role: 'SELLER', limit: '100' });
  for (const p of ['LOCKED', 'AWAITING_SELLER_ACCEPT', 'COMMITTED', 'AWAITING_TRADE', 'AWAITING_TERMINAL', ...alsoPhases]) q.append('phase', p);
  const r = await call<{ items?: DmarketDeal[]; deals?: DmarketDeal[] }>(keys, 'GET', `/marketplace-api/v2/p2p/deals?${q}`);
  return r.items ?? r.deals ?? [];
}

/** The Steam asset id a deal is about, wherever DMarket puts it ("instance:class:asset:app" or a field). */
export function dealSteamAssetId(d: DmarketDeal): string | null {
  const direct = d.steamAssetId ?? (d as any).asset?.steamAssetId ?? (d as any).item?.steamAssetId;
  if (typeof direct === 'string' && /^\d+$/.test(direct)) return direct;
  const composite = d.assetId ?? (d as any).asset?.id ?? (d as any).item?.assetId;
  const parts = typeof composite === 'string' ? composite.split(':') : [];
  return parts.length === 4 && /^\d+$/.test(parts[2]) ? parts[2] : null;
}
