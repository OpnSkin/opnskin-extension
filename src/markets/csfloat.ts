/**
 * CSFloat's seller API with the seller's own key (keys.ts). Only what
 * cross-listing needs: create, reprice and remove the seller's listings, and
 * see the seller's trades, so an item sold there comes off OpnSkin and the
 * other sites before the buyer is kept waiting.
 *
 * Contract (CSFloat does not publish a complete one; read from its API
 * reference and an open client, 2026-11-30): base https://csfloat.com/api/v1,
 * the key as-is in Authorization (no "Bearer"), money in integer USD cents,
 * ids as strings. No scraping: only the seller's own routes.
 */

import { marketRequest, MarketError } from './http';

const BASE = 'https://csfloat.com/api/v1';

const call = <T>(apiKey: string, method: string, path: string, body?: object): Promise<T> =>
  marketRequest<T>('csfloat', { method, url: `${BASE}${path}`, headers: { Authorization: apiKey }, body: body && JSON.stringify(body) });

/** Checks the key; the account's name for the settings line. */
export async function csfloatAccount(apiKey: string): Promise<{ name: string; steamId: string | null }> {
  const me = await call<{ user?: { username?: string; steam_id?: string } }>(apiKey, 'GET', '/me');
  return { name: me?.user?.username ?? 'CSFloat', steamId: me?.user?.steam_id ?? null };
}

export interface CsfloatListing {
  id: string;
  price: number;
  state?: string;
  item?: { asset_id?: string; market_hash_name?: string; icon_url?: string };
}

/** A buy-now listing of a Steam asset, price in USD cents. */
export async function csfloatList(apiKey: string, assetId: string, priceCents: number): Promise<CsfloatListing> {
  return call<CsfloatListing>(apiKey, 'POST', '/listings', { asset_id: assetId, type: 'buy_now', price: Math.round(priceCents) });
}

export async function csfloatReprice(apiKey: string, listingId: string, priceCents: number): Promise<CsfloatListing> {
  return call<CsfloatListing>(apiKey, 'PATCH', `/listings/${encodeURIComponent(listingId)}`, { price: Math.round(priceCents) });
}

/** One listing as CSFloat has it now (price changed on the site, sold, removed), or null when it no longer exists. */
export async function csfloatListing(apiKey: string, listingId: string): Promise<CsfloatListing | null> {
  try {
    return await call<CsfloatListing>(apiKey, 'GET', `/listings/${encodeURIComponent(listingId)}`);
  } catch (e) {
    if (e instanceof MarketError && e.status === 404) return null;
    throw e;
  }
}

/**
 * The seller's own listings on CSFloat (their stall), every page, or null when
 * CSFloat did not answer in full. Used to find listings made by hand there.
 */
export async function csfloatStall(apiKey: string, steamId: string): Promise<CsfloatListing[] | null> {
  const out: CsfloatListing[] = [];
  let cursor = '';
  for (let page = 0; page < 20; page++) {
    const q = new URLSearchParams({ limit: '100' });
    if (cursor) q.set('cursor', cursor);
    const r = await call<{ data?: CsfloatListing[]; cursor?: string } | CsfloatListing[]>(apiKey, 'GET', `/users/${encodeURIComponent(steamId)}/stall?${q}`);
    const list = Array.isArray(r) ? r : r?.data ?? [];
    out.push(...list);
    const next = Array.isArray(r) ? undefined : r?.cursor;
    if (!next || !list.length) return out;
    cursor = next;
  }
  return null;
}

/** Removes a listing; a 404 (already gone, sold or removed by hand) is not an error. */
export async function csfloatDelist(apiKey: string, listingId: string): Promise<void> {
  try {
    await call(apiKey, 'DELETE', `/listings/${encodeURIComponent(listingId)}`);
  } catch (e) {
    if (e instanceof MarketError && e.status === 404) return;
    throw e;
  }
}

export interface CsfloatTrade {
  id: string;
  state: string;
  contract_id: string;
  contract?: CsfloatListing;
  /** The Steam trade offer, once sent; `state` is Steam's own. */
  steam_offer?: { state?: number; sent_at?: string };
  trade_protection_ends_at?: string;
  verify_sale_at?: string;
}

/** The seller's live sales: sold, the Steam trade still to come or underway. */
export async function csfloatOpenSales(apiKey: string): Promise<CsfloatTrade[]> {
  const r = await call<{ trades?: CsfloatTrade[] } | CsfloatTrade[]>(apiKey, 'GET', '/me/trades?role=seller&state=queued,pending&limit=50&page=0');
  return Array.isArray(r) ? r : r?.trades ?? [];
}
