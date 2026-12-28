/**
 * Auto-delist: an OpnSkin listing comes down as soon as its item leaves the
 * seller's inventory in a trade that is not an OpnSkin sale.
 *
 * Why here and not on each marketplace: every P2P sale, whatever the site,
 * ends in a Steam trade offer from the seller's account. Watching the seller's
 * own offers covers CSFloat, any other P2P market and a gift to a friend
 * alike, with the Steam session the extension already uses, and no access to
 * any other site.
 *
 * What counts as "leaving":
 *   - an offer the seller SENT that gives the item away and is pending Steam
 *     Guard (9), active (2), accepted (3) or in Steam escrow (11). An active
 *     offer may still be declined; the listing is taken down anyway, since a
 *     buyer who pays meanwhile would get nothing, and the panel's log offers
 *     to put it back on sale in one click.
 *   - an offer the seller RECEIVED and accepted (3, 11) that gives it away.
 *     A received offer that is merely active is someone asking, not a sale.
 *
 * Never touched: offers that carry an OpnSkin transaction (their id is on the
 * transaction), and every listing that is not AVAILABLE (a listing already
 * bought is no longer AVAILABLE, so the seller's OpnSkin trade never matches).
 * The site checks ownership and status again on DELETE.
 *
 * Only on the OpnSkin account's own Steam session: offers read in another
 * account's session say nothing about this seller's items.
 */

import { errorMessage } from '../utils/errors';
import { getMyListings, delistOffer, getTransactions, getOpnSkinSteamId, type MyListing } from '../api/opnskin-client';
import { clearAccessToken, getAccessToken } from '../steam/access-token';
import { steamAccountMatches } from '../steam/trade-monitor';
import { TradeOfferState, type SteamTradeOffer, type SteamTradeOffersResponse } from '../steam/steam-types';
import { getSettings } from './settings';
import { captureError } from '../utils/sentry';

export const AUTO_DELIST_LOG_KEY = 'opnskin_autodelist_log';
const LOG_MAX = 50;
/** Offers changed within this window are read, so an accepted one is not missed between ticks. */
const LOOKBACK_S = 6 * 60 * 60;

const SENT_GONE = new Set<number>([
  TradeOfferState.Active,
  TradeOfferState.CreatedNeedsConfirmation,
  TradeOfferState.Accepted,
  TradeOfferState.InEscrow,
]);
const RECEIVED_GONE = new Set<number>([TradeOfferState.Accepted, TradeOfferState.InEscrow]);

export interface AutoDelistEntry {
  /** The OpnSkin listing that was taken down (deleted or archived by the site). */
  offerId: string;
  itemId: string;
  itemName: string;
  itemImage: string | null;
  price: number;
  game: string;
  tradeOfferId: string;
  state: number;
  at: number;
  /** False when the site refused (the listing changed meanwhile): shown, not retried. */
  ok: boolean;
  /** Set once the seller put it back on sale from the panel. */
  relisted?: boolean;
}

export async function getAutoDelistLog(): Promise<AutoDelistEntry[]> {
  try {
    return ((await chrome.storage.local.get(AUTO_DELIST_LOG_KEY))[AUTO_DELIST_LOG_KEY] as AutoDelistEntry[] | undefined) ?? [];
  } catch {
    return [];
  }
}

export async function markRelisted(offerId: string): Promise<void> {
  const log = await getAutoDelistLog();
  await chrome.storage.local.set({
    [AUTO_DELIST_LOG_KEY]: log.map((e) => (e.offerId === offerId ? { ...e, relisted: true } : e)),
  });
}

async function appendLog(entries: AutoDelistEntry[]): Promise<void> {
  const log = await getAutoDelistLog();
  await chrome.storage.local.set({ [AUTO_DELIST_LOG_KEY]: [...entries, ...log].slice(0, LOG_MAX) });
}

/** The offers of this Steam session, live and of the last hours. */
export async function fetchRecentOffers(token: string): Promise<{ sent: SteamTradeOffer[]; received: SteamTradeOffer[] }> {
  const cutoff = Math.floor(Date.now() / 1000) - LOOKBACK_S;
  const url =
    'https://api.steampowered.com/IEconService/GetTradeOffers/v1/' +
    `?access_token=${token}&get_sent_offers=1&get_received_offers=1&active_only=1` +
    `&time_historical_cutoff=${cutoff}&get_descriptions=0`;
  const resp = await fetch(url);
  // A token Steam refuses (revoked, another account): dropped, the next read gets a fresh one.
  if (resp.status === 401 || resp.status === 403) await clearAccessToken({ refusedBySteam: true });
  if (!resp.ok) throw new Error(`Steam API HTTP ${resp.status}`);
  const data = (await resp.json()) as SteamTradeOffersResponse;
  return { sent: data.response?.trade_offers_sent ?? [], received: data.response?.trade_offers_received ?? [] };
}

/** Pure part of the sweep: which listings the offers take away. Exported for reasoning, not I/O. */
export function listingsLeaving(
  listings: MyListing[],
  sent: SteamTradeOffer[],
  received: SteamTradeOffer[],
  opnskinOfferIds: Set<string>,
): Array<{ listing: MyListing; offer: SteamTradeOffer }> {
  const byAsset = new Map(listings.filter((l) => l.status === 'AVAILABLE').map((l) => [l.itemId, l]));
  if (byAsset.size === 0) return [];
  const out: Array<{ listing: MyListing; offer: SteamTradeOffer }> = [];
  const seen = new Set<string>();
  const scan = (offers: SteamTradeOffer[], states: Set<number>) => {
    for (const offer of offers) {
      if (!states.has(offer.trade_offer_state)) continue;
      if (opnskinOfferIds.has(String(offer.tradeofferid))) continue;
      for (const item of offer.items_to_give ?? []) {
        const listing = byAsset.get(String(item.assetid));
        if (!listing || seen.has(listing.id)) continue;
        seen.add(listing.id);
        out.push({ listing, offer });
      }
    }
  };
  scan(sent, SENT_GONE);
  scan(received, RECEIVED_GONE);
  return out;
}

let running = false;

/** One sweep. Runs on the background alarm; cheap when the seller has nothing listed. */
export async function sweepListings(): Promise<number> {
  if (running) return 0;
  running = true;
  try {
    const settings = await getSettings();
    if (!settings.autoDelist) return 0;

    let listings: MyListing[];
    try {
      listings = await getMyListings();
    } catch (err) {
      if (errorMessage(err) === 'NOT_AUTHENTICATED') return 0;
      throw err;
    }
    if (!listings.some((l) => l.status === 'AVAILABLE')) return 0;

    const expected = await getOpnSkinSteamId().catch(() => null);
    const token = await getAccessToken().catch(() => null);
    if (!expected || !token || !(await steamAccountMatches(token, expected))) return 0;
    // steamAccountMatches lets an unknown session through (for trade
    // monitoring); taking listings down needs a positive match.
    const current = await getAccessToken().catch(() => null);
    if (!current || current.steamId !== expected) return 0;

    const [{ sent, received }, transactions] = await Promise.all([fetchRecentOffers(current.token), getTransactions()]);
    const opnskinOfferIds = new Set(transactions.map((t) => t.steamTradeOfferId).filter((id): id is string => !!id));
    const leaving = listingsLeaving(listings, sent, received, opnskinOfferIds);
    if (leaving.length === 0) return 0;

    const entries: AutoDelistEntry[] = [];
    for (const { listing, offer } of leaving) {
      let ok = false;
      try {
        await delistOffer(listing.id);
        ok = true;
        console.log(`[OPNSKIN] Auto-delisted ${listing.itemName} (offer ${listing.id}): Steam trade #${offer.tradeofferid} state=${offer.trade_offer_state}`);
      } catch (err) {
        console.warn(`[OPNSKIN] Auto-delist refused for ${listing.id}:`, err);
      }
      entries.push({
        offerId: listing.id,
        itemId: listing.itemId,
        itemName: listing.itemName,
        itemImage: listing.itemImage,
        price: listing.price,
        game: listing.game,
        tradeOfferId: String(offer.tradeofferid),
        state: offer.trade_offer_state,
        at: Date.now(),
        ok,
      });
    }
    await appendLog(entries);
    chrome.runtime.sendMessage({ type: 'SP_LISTINGS_CHANGED' }).catch(() => {});
    return entries.filter((e) => e.ok).length;
  } catch (err) {
    console.error('[OPNSKIN] sweepListings error:', err);
    captureError(err, { context: 'sweepListings' });
    return 0;
  } finally {
    running = false;
  }
}
