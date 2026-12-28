/**
 * The wallet curve, kept by OpnSkin's server
 * for a signed-in user, so it moves hour by hour while the browser is closed
 * and starts exact instead of estimated.
 *
 * The extension's part:
 * - pushSnapshot (background, every 30 min at most): what the inventory holds
 *   now, both the normal and the trade-protected contexts, counted by name.
 *   While it reports, the server spends nothing reading this account.
 * - history-import.ts (background): Steam's inventory history, 90 days the
 *   first time, then what the server lacks (historyMissing).
 * - fetchSeries: the hourly points, cached locally so the panel draws at once.
 *
 * Without an OpnSkin session every call fails quietly and the panel keeps the
 * local curve (value-recorder.ts).
 */

import { apiGet, apiPost, OPNSKIN_BASE_URL } from '../api/opnskin-client';
import { loadSteamInventory, protectedHoldings } from './steam-inventory';
import { browserSteamId } from './value-recorder';
import type { InventoryMove, MoveNote } from './moves';
import { accountKey, CS2 } from './shown-game';
import type { Segment } from './history-job';

const DAY_MS = 86_400_000;
const KEEP_DAYS = 90;
const SNAP_AT_KEY = 'opnskin_value_snap_at';
const SERIES_KEY = 'opnskin_value_series';
const HIST_STATE_KEY = 'opnskin_value_hist_state';
const SNAP_EVERY_MS = 30 * 60_000;

export type SeriesDays = 7 | 30 | 90;

export interface SeriesView {
  points: Array<[number, number]>;
  historyFrom: number | null;
  historyTo: number | null;
  lastSeenAt: number | null;
  lastServerReadAt: number | null;
  serverReadStatus: string | null;
  intervalHours: number;
  /** The market's move over the period on what is held now (buys and sales left out). */
  marketChange?: { pct: number; delta: number } | null;
  /** Everything that came in or left, newest first (absent from an older server). */
  moves?: InventoryMove[];
}

/**
 * Whether the server keeps a curve per game. One from before would file a Rust
 * inventory under CS2: nothing of another game is sent until it has answered.
 */
let perGame = false;
export async function serverKeeps(appId: number): Promise<boolean> {
  if (appId === CS2 || perGame) return true;
  await fetchSeries(7, appId);
  return perGame;
}

/** The whole inventory of one game, counted by name; null when Steam did not answer in full. */
export async function ownHoldings(steamId: string, appId = CS2): Promise<Record<string, number> | null> {
  const inv = await loadSteamInventory(steamId, appId);
  // A few assets without a description are tolerated; a cut-short read (paging cap) is not.
  if (inv.status !== 'ok' || inv.items.length + 5 < inv.total) return null;
  // Without the protected items the value would drop by all of them: no answer, no reading.
  const out = await protectedHoldings(steamId, appId);
  if (!out) return null;
  for (const it of inv.items) out[it.n] = (out[it.n] ?? 0) + 1;
  return out;
}

/**
 * Sends the inventory to the server, at most every 30 minutes unless forced.
 * True when it changed: the server then recomputes the curve in the background.
 */
export async function pushSnapshot(force = false, appId = CS2): Promise<boolean> {
  const steamId = await browserSteamId();
  if (!steamId) return false;
  const account = accountKey(steamId, appId);
  const last = ((await chrome.storage.local.get(SNAP_AT_KEY))[SNAP_AT_KEY] as Record<string, number> | undefined) ?? {};
  if (!force && Date.now() - (last[account] ?? 0) < SNAP_EVERY_MS) return false;
  if (!(await serverKeeps(appId))) return false;
  const holdings = await ownHoldings(steamId, appId);
  if (!holdings) return false;
  // A game never held is not tracked; one emptied is, its curve goes to zero.
  if (appId !== CS2 && !last[account] && !Object.keys(holdings).length) return false;
  let changed = false;
  try {
    changed = !!(await apiPost<{ changed?: boolean }>('/api/extension/value/snapshot', { steamId, appId, holdings }))?.changed;
  } catch {
    return false; // not signed in to OpnSkin, or another account: the local curve stays
  }
  last[account] = Date.now();
  await chrome.storage.local.set({ [SNAP_AT_KEY]: last });
  return changed;
}

/** Cache key: per server too, so a curve fetched from one (a local test server, say) is never drawn for another. */
const seriesKey = (steamId: string, days: SeriesDays, appId: number) => `${OPNSKIN_BASE_URL}|${accountKey(steamId, appId)}:${days}`;

export async function fetchSeries(days: SeriesDays, appId = CS2): Promise<{ steamId: string; series: SeriesView | null } | null> {
  try {
    const r = await apiGet<{ steamId: string; appId?: number; series: SeriesView | null }>(`/api/extension/value/series?days=${days}&app=${appId}`);
    if (r.appId) perGame = true;
    if ((r.appId ?? CS2) !== appId) return null; // an older server: its curve is CS2's
    const all = ((await chrome.storage.local.get(SERIES_KEY))[SERIES_KEY] as Record<string, unknown> | undefined) ?? {};
    all[seriesKey(r.steamId, days, appId)] = { at: Date.now(), view: r.series };
    // The copy only makes the next opening faster: a full storage must not hide the answer.
    await chrome.storage.local.set({ [SERIES_KEY]: all }).catch(() => {});
    return r;
  } catch (e) {
    // The server has no such route (not deployed there): no cached curve stands in for it.
    if (/failed: 404/.test(String((e as Error)?.message))) await chrome.storage.local.remove(SERIES_KEY).catch(() => {});
    return null;
  }
}

/** What the user says about a move, kept on their OpnSkin account. */
export async function saveMoveNote(steamId: string, appId: number, key: string, note: MoveNote): Promise<void> {
  await apiPost('/api/extension/value/move-note', { steamId, appId, key, ...note });
}

export async function cachedSeries(steamId: string, days: SeriesDays, appId = CS2): Promise<SeriesView | null> {
  const all = (await chrome.storage.local.get(SERIES_KEY))[SERIES_KEY] as Record<string, { at: number; view: SeriesView | null }> | undefined;
  return all?.[seriesKey(steamId, days, appId)]?.view ?? null;
}

/** Accounts whose history was read to 90 days, or to its first row: nothing older to fetch. */
interface HistState {
  ended?: boolean;
  /** The reader that read it (HISTORY_READER). */
  reader?: number;
}

/** Raised when the reader understands more of Steam's page: the 90 days are read again once. 2: returned items, every dash. */
const HISTORY_READER = 2;

async function histStates(): Promise<Record<string, HistState>> {
  return ((await chrome.storage.local.get(HIST_STATE_KEY))[HIST_STATE_KEY] as Record<string, HistState> | undefined) ?? {};
}

export async function markHistoryEnded(steamId: string, appId: number): Promise<void> {
  await chrome.storage.local.set({ [HIST_STATE_KEY]: { ...(await histStates()), [accountKey(steamId, appId)]: { ended: true, reader: HISTORY_READER } } });
}

/** The stretches of history the server lacks: what is newer than its last upload (or 90 days the first time), then what is older than its oldest. */
export async function historyMissing(steamId: string, view: SeriesView, appId: number): Promise<Segment[]> {
  const floor = Date.now() - KEEP_DAYS * DAY_MS;
  const state = (await histStates())[accountKey(steamId, appId)];
  if (view.historyTo === null || state?.reader !== HISTORY_READER) return [{ cursor: null, until: floor }];
  const missing: Segment[] = [];
  // An hour of overlap: a window replaces what was stored for it.
  if (Date.now() - view.historyTo > 30 * 60_000) missing.push({ cursor: null, until: Math.max(floor, view.historyTo - 60 * 60_000) });
  if (!state.ended && view.historyFrom !== null && view.historyFrom > floor + DAY_MS) {
    missing.push({ cursor: { time: Math.floor(view.historyFrom / 1000), time_frac: 0, s: '0' }, until: floor });
  }
  return missing;
}
