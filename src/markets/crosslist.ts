/**
 * Cross-listing: an item listed on OpnSkin also goes on sale on the other sites
 * the seller connected (their own accounts, keys.ts), and comes off everywhere
 * as soon as it sells anywhere, so it is never sold twice. Nothing here is
 * about one site in particular: each is reached through its MarketApi.
 *
 * What counts as sold, checked every 3 minutes (background alarm) and right
 * after a listing:
 * - OpnSkin: a transaction where the seller's listing of that asset was paid
 *   (PENDING onwards).
 * - The other sites: a sale underway on that asset or listing (openSales).
 * - Anywhere: the asset left the Steam inventory (a trade, a gift).
 *
 * The record of what is listed where lives in this browser
 * (chrome.storage.local), per Steam account. OpnSkin's server receives only
 * the events (see log()): which asset was listed, removed or failed on which
 * site, and where it sold, for a signed-in account. Never the keys, listing
 * ids, prices or anything read from the other sites' accounts. The panel says
 * so where the seller connects a site (L.mkScope).
 */
import { delistOffer, getMyListings, getTransactions, sendCrossEvents, type NewListing } from '../api/opnskin-client';
import { getRates } from '../core/rates';
import { loadSteamInventory } from '../core/steam-inventory';
import { browserSteamId } from '../core/value-recorder';
import { CROSS_TEXT, notifyEvent, notifyLang } from '../core/notify';
import type { MarketApi } from './adapter';
import { MarketError } from './http';
import type { PriceMode } from './market-prices';
import { MARKET_LABEL, MARKETS, type Market, takesGame } from './keys';
import { rememberItems, rememberSales } from './market-memory';
import { connectedApis } from './registry';
import { reportSentTrades } from './report-sent';

const RECORDS_KEY = 'opnskin_crosslist';
const LOG_KEY = 'opnskin_crosslist_log';
const LOG_MAX = 60;

/**
 * A listing on one site. priceCents in USD; markupPct over the OpnSkin price
 * (for the optional auto-raise); byHand: listed by the seller on the site
 * itself, then followed (never repriced by the extension).
 */
export interface CrossListing {
  /** The site's id. DMarket's are saved as offerId, the others as listingId: read with idOf(). */
  listingId?: string;
  offerId?: string;
  priceCents: number;
  markupPct?: number;
  byHand?: boolean;
  at: number;
}

export type CrossRecord = {
  steamId: string;
  name: string;
  image: string | null;
} & Partial<Record<Market, CrossListing>>;

const idOf = (l: CrossListing) => l.listingId ?? l.offerId ?? '';
const withId = (market: Market, id: string) => (market === 'dmarket' ? { offerId: id } : { listingId: id });
/** The sites an item is on, besides OpnSkin. */
export const marketsOf = (on: Partial<Record<Market, unknown>>): Market[] => MARKETS.filter((m) => on[m] !== undefined);

type Records = Record<string, CrossRecord>; // by Steam asset id

export type Venue = Market | 'opnskin';

export interface CrossLogEntry {
  at: number;
  assetId: string;
  name: string;
  venue: Venue;
  action: 'listed' | 'delisted' | 'failed';
  /** Why it came off: where it sold, or that it left the inventory. */
  soldOn?: Venue | 'steam';
  message?: string;
}

async function loadRecords(): Promise<Records> {
  return ((await chrome.storage.local.get(RECORDS_KEY))[RECORDS_KEY] as Records | undefined) ?? {};
}

async function saveRecords(r: Records): Promise<void> {
  await rememberItems(Object.fromEntries(Object.entries(r).map(([a, { name, image }]) => [a, { name, image }])));
  await chrome.storage.local.set({ [RECORDS_KEY]: r });
}

async function log(entries: CrossLogEntry[]): Promise<void> {
  if (!entries.length) return;
  const all = ((await chrome.storage.local.get(LOG_KEY))[LOG_KEY] as CrossLogEntry[] | undefined) ?? [];
  await chrome.storage.local.set({ [LOG_KEY]: [...entries, ...all].slice(0, LOG_MAX) });
  chrome.runtime.sendMessage({ type: 'SP_CROSSLIST_CHANGED' }).catch(() => {});
  // OpnSkin's stats (does cross-listing sell here or elsewhere?): the facts
  // only, for a signed-in account; signed out or offline, nothing is sent.
  sendCrossEvents(entries.map((e) => ({ at: e.at, assetId: e.assetId, venue: e.venue, action: e.action, ...(e.soldOn ? { soldOn: e.soldOn } : {}) }))).catch(() => {});
}

export async function getCrossLog(): Promise<CrossLogEntry[]> {
  return ((await chrome.storage.local.get(LOG_KEY))[LOG_KEY] as CrossLogEntry[] | undefined) ?? [];
}

/** Where each of the account's assets is also listed. */
export async function getCrossRecords(): Promise<Records> {
  const steamId = await browserSteamId();
  const all = await loadRecords();
  return Object.fromEntries(Object.entries(all).filter(([, r]) => r.steamId === steamId));
}

const errText = (e: unknown) => (e instanceof MarketError || e instanceof BelowOpnSkin ? e.message : (e as Error)?.message ?? String(e));

/** EUR (OpnSkin's price) to USD cents (the other sites price in USD). */
export async function eurToUsdCents(eur: number): Promise<number | null> {
  const usd = (await getRates())?.USD;
  return usd && usd > 0 ? Math.round(eur * usd * 100) : null;
}

/**
 * OpnSkin always stays the cheapest place: an item is never offered for less
 * elsewhere than on OpnSkin. The floor is the OpnSkin price in USD cents,
 * rounded up; any price below it is refused.
 */
export async function floorCents(opnskinEur: number): Promise<number | null> {
  const usd = (await getRates())?.USD;
  return usd && usd > 0 ? Math.ceil(opnskinEur * usd * 100) : null;
}

/** The price on another site for an OpnSkin price and a markup (never under the floor). */
export async function priceFor(opnskinEur: number, markupPct: number): Promise<number | null> {
  const floor = await floorCents(opnskinEur);
  const cents = await eurToUsdCents(opnskinEur * (1 + Math.max(0, markupPct) / 100));
  return floor === null || cents === null ? null : Math.max(floor, cents);
}

export class BelowOpnSkin extends Error {
  constructor(readonly floorCents: number) {
    super(`below the OpnSkin price ($${(floorCents / 100).toFixed(2)} minimum)`);
  }
}

export interface CrossResult {
  market: Market;
  listed: number;
  /** code: the site's own reason, when it gives one (worded in the panel's i18n). */
  failed: Array<{ name: string; message: string; code?: string }>;
}

/**
 * Lists the given OpnSkin items on the chosen markets, each at its OpnSkin
 * price converted to USD and raised by `markupPct` (the other sites' own fees
 * are higher than OpnSkin's: the seller can keep the same net).
 */
export async function crossList(
  items: Array<NewListing & { itemId: string }>,
  markets: Market[],
  markup: number | Partial<Record<Market, number>> = 0,
  /** Exact prices (USD cents) instead of the markup: one for every item, or by asset id. */
  exactCents?: number | Record<string, number>,
): Promise<CrossResult[]> {
  const steamId = await browserSteamId();
  const apis = await connectedApis();
  if (!steamId) return markets.map((market) => ({ market, listed: 0, failed: items.map((i) => ({ name: i.itemName, message: 'Steam' })) }));
  const records = await loadRecords();
  const results: CrossResult[] = [];
  const entries: CrossLogEntry[] = [];
  for (const market of markets) {
    const res: CrossResult = { market, listed: 0, failed: [] };
    for (const it of items) {
      const markupPct = Math.max(0, typeof markup === 'number' ? markup : markup[market] ?? 0);
      const floor = await floorCents(it.price);
      const cents = (typeof exactCents === 'object' ? exactCents[it.itemId] : exactCents) ?? (await priceFor(it.price, markupPct));
      const rec: CrossRecord = records[it.itemId] ?? { steamId, name: it.itemName, image: it.itemImage ?? null };
      try {
        if (!takesGame(market, it.game)) throw new MarketError(`${market} does not take ${it.game} items`, 400, 'UNSUPPORTED_GAME');
        if (!cents || floor === null) throw new Error('USD rate unavailable');
        if (cents < floor) throw new BelowOpnSkin(floor);
        const kept = Math.round((cents / floor - 1) * 1000) / 10; // the markup actually applied, in %
        const api = apis.get(market);
        if (!api || rec[market]) continue;
        const { id } = await api.list(it.itemId, cents);
        rec[market] = { ...withId(market, id), priceCents: cents, markupPct: kept, at: Date.now() };
        records[it.itemId] = rec;
        res.listed++;
        entries.push({ at: Date.now(), assetId: it.itemId, name: it.itemName, venue: market, action: 'listed' });
      } catch (e) {
        res.failed.push({ name: it.itemName, message: errText(e), ...(e instanceof MarketError && e.code ? { code: String(e.code) } : {}) });
        entries.push({ at: Date.now(), assetId: it.itemId, name: it.itemName, venue: market, action: 'failed', message: errText(e) });
      }
    }
    results.push(res);
  }
  await saveRecords(records);
  await log(entries);
  return results;
}

/** Takes an asset off every venue but the one it sold on. */
async function delistEverywhere(assetId: string, soldOn: Venue | 'steam', records: Records): Promise<CrossLogEntry[]> {
  const rec = records[assetId];
  const apis = await connectedApis();
  const entries: CrossLogEntry[] = [];
  const name = rec?.name ?? assetId;
  const done = (venue: Venue, ok: boolean, message?: string) =>
    entries.push({ at: Date.now(), assetId, name, venue, action: ok ? 'delisted' : 'failed', soldOn, message });

  for (const market of rec ? marketsOf(rec) : []) {
    const api = apis.get(market);
    if (soldOn === market) delete rec[market];
    else if (api) {
      try {
        await api.delist(idOf(rec[market]!));
        delete rec[market];
        done(market, true);
      } catch (e) {
        done(market, false, errText(e));
      }
    }
  }

  if (soldOn !== 'opnskin' && soldOn !== 'steam') {
    // The OpnSkin listing of that asset, if still for sale.
    try {
      const mine = (await getMyListings()).find((l) => l.itemId === assetId && l.status === 'AVAILABLE');
      if (mine) {
        await delistOffer(mine.id);
        done('opnskin', true);
      }
    } catch (e) {
      done('opnskin', false, errText(e));
    }
  }
  // Nothing left listed elsewhere: forget it.
  if (rec && !marketsOf(rec).length) delete records[assetId];
  return entries;
}

/** OpnSkin statuses from which the seller's item is committed to an OpnSkin buyer. */
const OPNSKIN_SOLD = new Set(['PENDING', 'ACCEPTED', 'TRADE_SENT', 'IN_ESCROW', 'PENDING_VERIFICATION', 'COMPLETED']);

let sweeping: Promise<number> | null = null;

/** One pass: whatever sold somewhere comes off everywhere else. Returns how many assets were handled. */
export function sweepCrossListings(): Promise<number> {
  if (!sweeping) sweeping = sweep().finally(() => (sweeping = null));
  return sweeping;
}

async function sweep(): Promise<number> {
  const steamId = await browserSteamId();
  if (!steamId) return 0;
  const records = await loadRecords();
  const apis = await connectedApis();
  if (!apis.size) return 0;
  // Listings made by hand on the other sites, of items on sale on OpnSkin: followed too.
  const adopted = await adoptHandListings(records, steamId, apis);
  const mine = Object.entries(records).filter(([, r]) => r.steamId === steamId);
  if (!mine.length) {
    await saveRecords(records);
    await log(adopted);
    return 0;
  }
  const refreshed = [...adopted, ...(await refreshFromMarkets(records, steamId, apis))];
  const sold = new Map<string, Venue | 'steam'>();

  for (const [market, api] of apis) {
    try {
      const byListing = new Map(mine.flatMap(([a, r]) => (r[market] ? [[idOf(r[market]), a] as const] : [])));
      const sales = await api.openSales();
      for (const s of sales) {
        const asset = s.asset ?? byListing.get(s.listingId ?? '');
        if (asset && records[asset] && !sold.has(asset)) sold.set(asset, market);
      }
      // Sent since the last pass: the site hears it even with the panel closed.
      await reportSentTrades(sales, apis);
    } catch (e) {
      console.warn(`[OPNSKIN] ${MARKET_LABEL[market]} sales not read:`, errText(e));
    }
  }
  try {
    for (const tx of await getTransactions()) {
      const asset = tx.offer?.itemId;
      if (tx.isSeller && asset && records[asset] && OPNSKIN_SOLD.has(tx.status) && !sold.has(asset)) sold.set(asset, 'opnskin');
    }
  } catch {
    /* not signed in to OpnSkin: the other venues still count */
  }
  // Taken off OpnSkin on the site: that is about OpnSkin only. The other
  // sites keep selling it and stay followed between themselves (sold on one,
  // off the other); the panel's Remove asks the seller instead.
  // Gone from the Steam inventory (traded, gifted): off everywhere.
  const inv = await loadSteamInventory(steamId, 730);
  if (inv.status === 'ok' && inv.items.length + 5 >= inv.total) {
    const held = new Set(inv.items.map((i) => i.a));
    for (const [asset] of mine) if (!held.has(asset) && !sold.has(asset)) sold.set(asset, 'steam');
  }

  const entries: CrossLogEntry[] = [...refreshed];
  await rememberItems(Object.fromEntries(mine.map(([a, { name, image }]) => [a, { name, image }])));
  for (const [asset, venue] of sold) {
    const name = records[asset]?.name ?? asset;
    if (venue !== 'opnskin' && venue !== 'steam') await rememberSales([{ at: Date.now(), asset, name, market: venue }]);
    const done = await delistEverywhere(asset, venue, records);
    entries.push(...done);
    await notifySale(asset, name, venue, done).catch(() => {});
  }
  // Only if the seller asked for it (Settings): the extension never changes a
  // price the seller set on a site on its own initiative.
  if ((await getCrossPrefs()).autoRaise) entries.push(...(await keepAboveOpnSkin(records, steamId)));
  await saveRecords(records);
  await log(entries);
  return sold.size;
}

/** The seller took an OpnSkin listing down by hand: offer the same elsewhere. */
export async function delistElsewhere(assetId: string): Promise<CrossLogEntry[]> {
  const records = await loadRecords();
  const entries = await delistEverywhere(assetId, 'opnskin', records);
  await saveRecords(records);
  await log(entries);
  return entries;
}


async function connectedApi(market: Market): Promise<MarketApi> {
  const api = (await connectedApis()).get(market);
  if (!api) throw new Error('not connected');
  return api;
}

/** Takes an asset off one other market only (the OpnSkin listing and the other site stay). */
export async function removeFrom(assetId: string, market: Market): Promise<void> {
  const records = await loadRecords();
  const rec = records[assetId];
  if (!rec) return;
  const entry: CrossLogEntry = { at: Date.now(), assetId, name: rec.name, venue: market, action: 'delisted' };
  try {
    if (rec[market]) await (await connectedApi(market)).delist(idOf(rec[market]));
  } catch (e) {
    await log([{ ...entry, action: 'failed', message: errText(e) }]);
    throw e;
  }
  delete rec[market];
  if (!marketsOf(rec).length) delete records[assetId];
  await saveRecords(records);
  await log([entry]);
}

const PREFS_KEY = 'opnskin_crosslist_prefs';

/** The sell sheet's last choices: which sites, and the markup there. */
export interface CrossPrefs {
  markets: Market[];
  /** Markup over the OpnSkin price, per site (never negative). */
  markups: Partial<Record<Market, number>>;
  /** How prices there are chosen. Unset: the last markups decide. */
  mode?: PriceMode;
  /**
   * Off by default: when on, listings the extension made are raised to the
   * OpnSkin price (plus their markup) whenever they end up under it.
   */
  autoRaise?: boolean;
}

export async function getCrossPrefs(): Promise<CrossPrefs> {
  const p = (await chrome.storage.local.get(PREFS_KEY))[PREFS_KEY] as (CrossPrefs & { markupPct?: number }) | undefined;
  const old = p?.markupPct ?? 0;
  return { markets: p?.markets ?? [], markups: p?.markups ?? { csfloat: old, dmarket: old }, mode: p?.mode, autoRaise: !!p?.autoRaise };
}

/** Partial update: what is not given is kept. */
export async function setCrossPrefs(p: Partial<CrossPrefs>): Promise<void> {
  await chrome.storage.local.set({ [PREFS_KEY]: { ...(await getCrossPrefs()), ...p } });
}

/** One line for the toast after a listing: what went where, and the first refusal. */
export function crossSummary(
  results: CrossResult[],
  label: Record<Market, string>,
  listed: (n: number) => string,
  refused: (n: number) => string,
  reason: (site: string, code: string | undefined, message: string) => string,
): string {
  return results
    .map((r) => `${label[r.market]} : ${listed(r.listed)}${r.failed.length ? ` · ${refused(r.failed.length)} (${reason(label[r.market], r.failed[0].code, r.failed[0].message)})` : ''}`)
    .join(' · ');
}

/** A new price on one other site, never under the OpnSkin price. */
export async function repriceOn(assetId: string, market: Market, priceCents: number, opnskinEur: number): Promise<void> {
  const floor = await floorCents(opnskinEur);
  if (floor === null) throw new Error('USD rate unavailable');
  if (priceCents < floor) throw new BelowOpnSkin(floor);
  const records = await loadRecords();
  const rec = records[assetId];
  if (!rec?.[market]) throw new Error('not listed there');
  const kept = Math.round((priceCents / floor - 1) * 1000) / 10;
  const { id } = await (await connectedApi(market)).reprice(idOf(rec[market]), priceCents);
  rec[market] = { ...rec[market], ...withId(market, id), priceCents, markupPct: kept };
  await saveRecords(records);
  await log([{ at: Date.now(), assetId, name: rec.name, venue: market, action: 'listed', message: `$${(priceCents / 100).toFixed(2)}` }]);
}

/**
 * OpnSkin's price went up (set to market, live pricing): the other sites go
 * up with it, keeping their markup, so OpnSkin never ends up the dearest.
 * A drop on OpnSkin leaves them where they are (still dearer).
 */
async function keepAboveOpnSkin(records: Records, steamId: string): Promise<CrossLogEntry[]> {
  const mine = Object.entries(records).filter(([, r]) => r.steamId === steamId && marketsOf(r).length > 0);
  if (!mine.length) return [];
  let listings: Awaited<ReturnType<typeof getMyListings>>;
  try {
    listings = await getMyListings();
  } catch {
    return [];
  }
  const apis = await connectedApis();
  const byAsset = new Map(listings.filter((l) => l.status === 'AVAILABLE').map((l) => [l.itemId, l.price]));
  const entries: CrossLogEntry[] = [];
  for (const [asset, rec] of mine) {
    const eur = byAsset.get(asset);
    if (!eur) continue;
    const floor = await floorCents(eur);
    if (floor === null) continue;
    for (const m of marketsOf(rec)) {
      const at = rec[m];
      const api = apis.get(m);
      // Hand-made listings are never repriced; nor an unknown price (0).
      if (!at || !api || at.byHand || !(at.priceCents > 0) || at.priceCents >= floor) continue;
      const target = (await priceFor(eur, at.markupPct ?? 0)) ?? floor;
      try {
        const { id } = await api.reprice(idOf(at), target);
        rec[m] = { ...at, ...withId(m, id), priceCents: target };
        entries.push({ at: Date.now(), assetId: asset, name: rec.name, venue: m, action: 'listed', message: `raised to $${(target / 100).toFixed(2)} (OpnSkin price went up)` });
      } catch (e) {
        entries.push({ at: Date.now(), assetId: asset, name: rec.name, venue: m, action: 'failed', message: errText(e) });
      }
    }
  }
  return entries;
}

const VENUE_LABEL: Record<Venue, string> = { opnskin: 'OpnSkin', ...MARKET_LABEL };
export const VENUE_PAGE: Record<Venue, string> = {
  opnskin: 'https://opnskin.com/trades',
  csfloat: 'https://csfloat.com/trades',
  dmarket: 'https://dmarket.com/',
  skins: 'https://skins.com/',
  whitemarket: 'https://white.market/',
};

/**
 * The seller hears about it (if notifications are on): a sale on another
 * site, which the seller completes there; and any listing that could not
 * come down after a sale, the one case where the item could sell twice. A
 * sale on OpnSkin is already notified by the transaction itself.
 */
async function notifySale(asset: string, name: string, soldOn: Venue | 'steam', done: CrossLogEntry[]): Promise<void> {
  const t = CROSS_TEXT[notifyLang()];
  if (soldOn !== 'opnskin' && soldOn !== 'steam') {
    const off = done.filter((e) => e.action === 'delisted').map((e) => VENUE_LABEL[e.venue]).join(', ');
    await notifyEvent(`cross:${soldOn}:${asset}`, t.soldOn(VENUE_LABEL[soldOn]), t.body[soldOn](name, off), VENUE_PAGE[soldOn]);
  }
  if (soldOn === 'steam') return; // gone by the seller's own hand: nothing to tell
  for (const f of done.filter((e) => e.action === 'failed')) {
    await notifyEvent(`cross-fail:${f.venue}:${asset}`, t.manual(VENUE_LABEL[f.venue]), t.manualBody(name, VENUE_LABEL[soldOn]), VENUE_PAGE[f.venue]);
  }
}

/**
 * What the seller changed on the sites themselves, read back before anything
 * else: a new price, a DMarket offer recreated by a reprice (a new offer id,
 * found again by its Steam asset), a listing removed there by hand. Without
 * it, a sale elsewhere would try to remove an offer that no longer exists and
 * leave the new one on sale. Conservative: a listing is only forgotten when
 * the site answered in full and plainly does not have it.
 */
async function refreshFromMarkets(records: Records, steamId: string, apis: Map<Market, MarketApi>): Promise<CrossLogEntry[]> {
  const entries: CrossLogEntry[] = [];
  const mine = Object.entries(records).filter(([, r]) => r.steamId === steamId);
  for (const [market, api] of apis) {
    const followed = mine.flatMap(([asset, r]) => (r[market] ? [{ asset, id: idOf(r[market]) }] : []));
    if (!followed.length) continue;
    const site = MARKET_LABEL[market];
    const now = await api.current(followed);
    for (const { asset, id } of followed) {
      const rec = records[asset];
      const was = rec[market]!;
      const l = now.get(asset);
      if (!l) continue;
      const note = (action: 'listed' | 'delisted', message: string) => entries.push({ at: Date.now(), assetId: asset, name: rec.name, venue: market, action, message });
      if (l.gone) {
        // Not there any more, and not sold (a sale shows in openSales): removed there by hand.
        delete rec[market];
        note('delisted', `removed on ${site}`);
        continue;
      }
      if (l.id !== id) note('listed', `offer recreated on ${site} (reprice there): followed`);
      if (l.priceCents != null && l.priceCents !== was.priceCents) note('listed', `price changed on ${site}: $${(l.priceCents / 100).toFixed(2)}`);
      rec[market] = { ...was, ...withId(market, l.id), priceCents: l.priceCents ?? was.priceCents };
    }
  }
  for (const [asset, rec] of mine) if (!marketsOf(rec).length) delete records[asset];
  return entries;
}

/**
 * A listing the seller made by hand on another site, of an item also on sale
 * on OpnSkin, is taken in as if the extension had made it: it comes off
 * when the item sells elsewhere, and is raised if under the OpnSkin price.
 * Only items on sale on OpnSkin (where selling twice could happen); the
 * seller's other listings there are left alone.
 */
async function adoptHandListings(records: Records, steamId: string, apis: Map<Market, MarketApi>): Promise<CrossLogEntry[]> {
  let opn: Awaited<ReturnType<typeof getMyListings>>;
  try {
    opn = (await getMyListings()).filter((l) => l.status === 'AVAILABLE');
  } catch {
    return [];
  }
  if (!opn.length) return [];
  const byAsset = new Map(opn.map((l) => [l.itemId, l]));
  const entries: CrossLogEntry[] = [];
  for (const [market, api] of apis) {
    for (const there of (await api.listings(steamId).catch(() => null)) ?? []) {
      const l = there.asset ? byAsset.get(there.asset) : undefined;
      if (!l || !there.forSale || records[l.itemId]?.[market]) continue;
      const rec: CrossRecord = (records[l.itemId] ??= { steamId, name: l.itemName, image: l.itemImage ?? null });
      rec[market] = { ...withId(market, there.id), priceCents: there.priceCents ?? 0, byHand: true, at: Date.now() };
      entries.push({ at: Date.now(), assetId: l.itemId, name: rec.name, venue: market, action: 'listed', message: `listed by hand on ${MARKET_LABEL[market]}: now followed` });
    }
  }
  return entries;
}

/** On sale on other sites only; under each site's name, its price there in USD cents (0: unknown). */
export type ElsewhereItem = {
  /** Steam asset id */
  asset: string;
  name: string;
  image: string | null;
  /** The listing's id on each site: what a new price or a removal is addressed to. */
  ids: Partial<Record<Market, string>>;
} & Partial<Record<Market, number>>;

/**
 * What the seller has on sale on the other sites but not on OpnSkin: the
 * extension's own listings taken off OpnSkin, and listings made by hand there.
 * For the panel's "on sale elsewhere only" (one tap puts them on OpnSkin); run
 * in the background, the keys never leave it. Nothing is published, changed or
 * followed from here.
 */
export async function elsewhereOnly(): Promise<ElsewhereItem[] | null> {
  const steamId = await browserSteamId();
  if (!steamId) return null;
  let onOpn: Set<string>;
  try {
    onOpn = new Set((await getMyListings()).filter((l) => l.status === 'AVAILABLE').map((l) => l.itemId));
  } catch {
    return null;
  }
  const out = new Map<string, ElsewhereItem>();
  const add = (asset: string, name: string, image: string | null, m: Market, cents: number | null, id: string) => {
    if (onOpn.has(asset)) return;
    const e: ElsewhereItem = out.get(asset) ?? { asset, name, image, ids: {} };
    e.ids[m] = id; // read live after the records: the site's current id wins
    if (!e.image && image) e.image = image;
    if (cents && cents > 0) e[m] = cents;
    else if (e[m] === undefined) e[m] = 0;
    out.set(asset, e);
  };
  for (const [asset, r] of Object.entries(await loadRecords())) {
    if (r.steamId !== steamId) continue;
    for (const m of marketsOf(r)) add(asset, r.name, r.image, m, r[m]!.priceCents, idOf(r[m]!));
  }
  for (const [market, api] of await connectedApis()) {
    for (const l of (await api.listings(steamId).catch(() => null)) ?? []) {
      if (l.asset && l.forSale) add(l.asset, l.name ?? l.asset, l.image ?? null, market, l.priceCents, l.id);
    }
  }
  await rememberItems(Object.fromEntries([...out.values()].map((e) => [e.asset, { name: e.name, image: e.image }])));
  return [...out.values()];
}

/**
 * A new price for an item on sale on another site only. No OpnSkin floor: it
 * has no OpnSkin price. Works for listings made by hand there too.
 */
export async function repriceElsewhere(item: ElsewhereItem, market: Market, priceCents: number): Promise<void> {
  const id = item.ids[market];
  if (!id) throw new Error('not listed there');
  const now = await (await connectedApi(market)).reprice(id, priceCents);
  const records = await loadRecords();
  const rec = records[item.asset];
  if (rec?.[market]) rec[market] = { ...rec[market], ...withId(market, now.id), priceCents };
  await saveRecords(records);
  await log([{ at: Date.now(), assetId: item.asset, name: item.name, venue: market, action: 'listed', message: `$${(priceCents / 100).toFixed(2)}` }]);
}

/** Takes an item on sale on other sites only off one of them. */
export async function removeElsewhere(item: ElsewhereItem, market: Market): Promise<void> {
  const id = item.ids[market];
  if (!id) throw new Error('not listed there');
  await (await connectedApi(market)).delist(id);
  const records = await loadRecords();
  const rec = records[item.asset];
  if (rec) {
    delete rec[market];
    if (!marketsOf(rec).length) delete records[item.asset];
    await saveRecords(records);
  }
  await log([{ at: Date.now(), assetId: item.asset, name: item.name, venue: market, action: 'delisted' }]);
}
