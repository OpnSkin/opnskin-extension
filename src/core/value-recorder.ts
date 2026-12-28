/**
 * The wallet curve, the simple way: the extension notes what the whole Steam
 * inventory is worth (OpnSkin prices), at most every 30 minutes, and the panel
 * draws those notes. No OpnSkin account, no site route, no sync: the browser's
 * Steam session and the public prices are enough.
 *
 * Sources of a reading:
 * - the background, on its 3-minute alarm and when the panel opens: a full
 *   read of the inventory (core/inventory-summary, the same read the profile
 *   strip uses), throttled to one every 30 minutes;
 * - the Steam inventory page, when it has the whole inventory's value.
 *
 * A sale shows as a step down: it is what the inventory is worth, as in any
 * wallet app. Kept 90 days, per Steam account and game (switching accounts
 * in the browser shows the other account's curve, never a mix).
 */

import { getInventorySummary } from './inventory-summary';
import { protectedHoldings } from './steam-inventory';
import { getHistory } from './price-cache';
import { getSettings } from './settings';
import { isSupportedApp, type InventoryValueSnapshot } from './messages';
import { accountKey, CS2, followGame } from './shown-game';

const snapKey = (appId: number) => (appId === CS2 ? 'opnskin_inventory_value' : `opnskin_inventory_value_${appId}`);
const BACKFILL_KEY = 'opnskin_value_backfill';
const BACKFILL_TOP = 10;
const CHANGE_KEY = 'opnskin_market_change';
const DAY_MS = 24 * 60 * 60 * 1000;
const HIST_KEY = 'opnskin_value_history';
const GAP_MS = 30 * 60 * 1000;
const KEEP_MS = 90 * 24 * 60 * 60 * 1000;

export interface ValueNote {
  t: number;
  v: number;
}
type History = Record<string, ValueNote[]>;

/** The Steam account signed in to this browser, from its login cookie. */
export async function browserSteamId(): Promise<string | null> {
  try {
    const c = await chrome.cookies.get({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure' });
    return c ? (/^(7656119\d{10})/.exec(decodeURIComponent(c.value))?.[1] ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * The curve to draw: the estimated past (see backfill) up to the first real
 * note, then the real notes. Oldest first.
 */
export async function getValueHistory(steamId: string | null, appId = CS2): Promise<ValueNote[]> {
  if (!steamId) return [];
  const store = await chrome.storage.local.get([HIST_KEY, BACKFILL_KEY]);
  const account = accountKey(steamId, appId);
  const notes = ((store[HIST_KEY] as History | undefined) ?? {})[account] ?? [];
  const past = ((store[BACKFILL_KEY] as Record<string, Backfill> | undefined) ?? {})[account]?.points ?? [];
  const firstReal = notes[0]?.t ?? Infinity;
  return [...past.filter((p) => p.t < firstReal), ...notes];
}

interface Backfill {
  at: number;
  points: ValueNote[];
}

/**
 * The past month, estimated once per Steam account so a new install does not
 * start on an empty (or flat) curve: the most valuable items' daily prices over
 * 30 days (the public per-item history the Steam pages already use, 3 requests
 * at a time), summed and scaled to end on today's value. Real notes take over
 * from there. It follows the market of what you hold today: real moves, no
 * smoothing.
 */
type Top = Array<{ name: string; count: number }>;

/** Daily prices over 30 days of each item, 3 requests at a time (cached an hour by price-cache). */
async function dailyPrices(appId: number, top: Top): Promise<Array<Map<string, number>>> {
  const series: Array<Map<string, number>> = top.map(() => new Map());
  let next = 0;
  const worker = async () => {
    while (next < top.length) {
      const i = next++;
      const h = await getHistory(appId, top[i].name, '30d').catch(() => []);
      series[i] = new Map(h.filter((p) => p.p > 0).map((p) => [p.d, p.p]));
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return series;
}

const enough = (series: Array<Map<string, number>>, top: Top) => series.filter((m) => m.size > 1).length >= Math.min(3, top.length);

/**
 * The market's move over 30 days on what you hold now: today's items, priced
 * today against 30 days ago. Your buys and sales don't count, only prices: a
 * knife bought this week is no "+150 %".
 */
async function marketChange(account: string, top: Top, series: Array<Map<string, number>>): Promise<void> {
  if (!enough(series, top)) return;
  let then = 0;
  let now = 0;
  top.forEach((item, i) => {
    const days = [...series[i].keys()].sort();
    if (days.length < 2) return;
    then += series[i].get(days[0])! * item.count;
    now += series[i].get(days[days.length - 1])! * item.count;
  });
  if (!(then > 0)) return;
  const all = ((await chrome.storage.local.get(CHANGE_KEY))[CHANGE_KEY] as Record<string, MarketChange> | undefined) ?? {};
  all[account] = { pct: now / then - 1, at: Date.now() };
  await chrome.storage.local.set({ [CHANGE_KEY]: all });
}

export interface MarketChange {
  /** 0.05 = +5 % over 30 days. */
  pct: number;
  at: number;
}

export async function getMarketChange(steamId: string | null, appId = CS2): Promise<MarketChange | null> {
  if (!steamId) return null;
  const all = (await chrome.storage.local.get(CHANGE_KEY))[CHANGE_KEY] as Record<string, MarketChange> | undefined;
  return all?.[accountKey(steamId, appId)] ?? null;
}

async function backfill(account: string, total: number, top: Top, series: Array<Map<string, number>>): Promise<void> {
  const all = ((await chrome.storage.local.get(BACKFILL_KEY))[BACKFILL_KEY] as Record<string, Backfill> | undefined) ?? {};
  if (all[account] || top.length === 0 || !(total > 0)) return;
  if (!enough(series, top)) return; // too little to stand on: try again later

  const days: string[] = [];
  for (let i = 30; i >= 0; i--) days.push(new Date(Date.now() - i * DAY_MS).toISOString().slice(0, 10));
  const sums = days.map(() => 0);
  top.forEach((item, i) => {
    const m = series[i];
    if (!m || m.size === 0) return;
    // Before its first known price an item counts at that price (no jump when it appears).
    let last = m.get([...m.keys()].sort()[0])!;
    days.forEach((d, k) => {
      const p = m.get(d);
      if (p) last = p;
      sums[k] += last * item.count;
    });
  });
  const end = sums[sums.length - 1];
  if (!(end > 0)) return;
  const k = total / end;
  // One point a day at noon UTC; today is left to the real notes.
  const points = days.slice(0, -1).map((d, i) => ({ t: Date.parse(`${d}T12:00:00Z`), v: Math.round(sums[i] * k * 100) / 100 }));
  all[account] = { at: Date.now(), points };
  await chrome.storage.local.set({ [BACKFILL_KEY]: all });
  chrome.runtime.sendMessage({ type: 'SP_VALUE_CHANGED' }).catch(() => {});
}

/** Store a whole-inventory value: the latest snapshot, and a note on the curve. */
export async function recordValue(snap: InventoryValueSnapshot): Promise<void> {
  if (!isSupportedApp(snap.appId) || !snap.steamId || !(snap.total > 0)) return;
  const account = accountKey(snap.steamId, snap.appId);
  await chrome.storage.local.set({ [snapKey(snap.appId)]: snap });
  const all = ((await chrome.storage.local.get(HIST_KEY))[HIST_KEY] as History | undefined) ?? {};
  const notes = (all[account] ?? []).filter((n) => n.t > snap.at - KEEP_MS);
  const last = notes[notes.length - 1];
  const note = { t: snap.at, v: Math.round(snap.total * 100) / 100 };
  // Within the gap the last note takes the new value (its time stays, so a page
  // reporting every few seconds still makes one note per 30 minutes): the line
  // always ends on the latest value.
  if (last && snap.at - last.t < GAP_MS) notes[notes.length - 1] = { t: last.t, v: note.v };
  else notes.push(note);
  all[account] = notes;
  await chrome.storage.local.set({ [HIST_KEY]: all });
  chrome.runtime.sendMessage({ type: 'SP_VALUE_CHANGED' }).catch(() => {});
}

/** The last whole-inventory value of this account in this game. */
export async function getValueSnapshot(steamId: string | null, appId = CS2): Promise<InventoryValueSnapshot | null> {
  const snap = (await chrome.storage.local.get(snapKey(appId)))[snapKey(appId)] as InventoryValueSnapshot | undefined;
  // A value read in another Steam account's session is not this account's.
  return snap?.steamId && snap.steamId === steamId ? snap : null;
}

const running = new Map<number, Promise<{ empty: boolean }>>();

/** Read the whole inventory and note its value, unless a note is recent. `empty`: Steam answered, no item of this game. */
export function refreshInventoryValue(force = false, appId = CS2): Promise<{ empty: boolean }> {
  const already = running.get(appId);
  if (already) return already;
  const run = (async () => {
    const some = { empty: false };
    const steamId = await browserSteamId();
    if (!steamId) return some;
    const account = accountKey(steamId, appId);
    const snap = await getValueSnapshot(steamId, appId);
    const fresh = !!snap && Date.now() - snap.at < (force ? 5 * 60 * 1000 : GAP_MS);
    const hasPast = !!((await chrome.storage.local.get(BACKFILL_KEY))[BACKFILL_KEY] as Record<string, Backfill> | undefined)?.[account];
    if (fresh && hasPast) return some;
    const settings = await getSettings();
    const held = await protectedHoldings(steamId, appId);
    if (!held) return some; // Steam busy: a value without the protected items would be a false drop
    const s = await getInventorySummary(steamId, appId, settings.priceSource, BACKFILL_TOP, held);
    if (s.status !== 'ok') return some;
    if (s.count === 0) return { empty: true };
    await followGame(appId);
    await recordValue({ appId, steamId, count: s.count, priced: s.priced, total: s.value, at: Date.now() });
    const series = await dailyPrices(appId, s.top);
    await backfill(account, s.value, s.top, series);
    await marketChange(account, s.top, series);
    chrome.runtime.sendMessage({ type: 'SP_VALUE_CHANGED' }).catch(() => {});
    return some;
  })()
    .catch((err) => {
      console.warn('[OPNSKIN] inventory value not read:', err);
      return { empty: false };
    })
    .finally(() => running.delete(appId));
  running.set(appId, run);
  return run;
}
