/**
 * Price cache, lives in the background service worker.
 *
 * Primary tier: the per-game snapshot (/api/extension/prices/snapshot), every
 * known price for the game in one CDN-cached file. Downloaded once per 15
 * minutes (conditional, so an unchanged snapshot costs a 304), kept in
 * IndexedDB across worker restarts, and served stale while it refreshes, so
 * an inventory of any size prices instantly.
 *
 * Fallback tier, used only until a snapshot exists for the game: per-name
 * lookups, in an in-memory map for the life of the worker and in
 * chrome.storage.local so a fresh worker (MV3 kills idle ones) doesn't refetch
 * an inventory the user looked at two minutes ago. Entries expire after
 * 15 minutes, matching the server's Cache-Control.
 *
 * Fetches are unauthenticated GETs so the CDN can cache them too.
 */
import { SITE_URL } from '../config';
import type { PriceEntry, PriceMap, HistoryPoint } from './messages';
import { idbGet, idbSet } from './idb';

const TTL_MS = 15 * 60 * 1000;
const CHUNK = 100;
const CONCURRENCY = 3;
const MAX_ENTRIES_PER_APP = 6000;

interface CachedEntry {
  p: PriceEntry | null;
  t: number;
}

type AppCache = Record<string, CachedEntry>;

const memory = new Map<number, AppCache>();
const inflight = new Map<string, Promise<PriceMap>>();

/**
 * Backoff shared by every fetch in this module. A 429 or a 5xx pauses all
 * outgoing requests (30s, doubling to 10 min) and failed names are cached as
 * unknown for the pause, so a page that keeps mutating, or a user hammering
 * refresh, never turns a struggling server into a stampede.
 */
const FAIL_TTL_MS = 2 * 60 * 1000;
let backoffUntil = 0;
let backoffMs = 30_000;

function inBackoff(): boolean {
  return Date.now() < backoffUntil;
}

function noteFailure(status?: number) {
  backoffUntil = Date.now() + backoffMs;
  backoffMs = Math.min(backoffMs * 2, 10 * 60 * 1000);
  console.warn(`[OPNSKIN] price API ${status ?? 'error'}, pausing requests for ${Math.round((backoffUntil - Date.now()) / 1000)}s`);
}

function noteSuccess() {
  backoffMs = 30_000;
}

function retryAfterMs(resp: Response): number | null {
  const header = resp.headers.get('Retry-After');
  const sec = header ? Number(header) : NaN;
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : null;
}

const storageKey = (appId: number) => `opnskin_pc_${appId}`;

async function loadApp(appId: number): Promise<AppCache> {
  let cache = memory.get(appId);
  if (cache) return cache;
  try {
    const stored = await chrome.storage.local.get(storageKey(appId));
    cache = (stored[storageKey(appId)] as AppCache | undefined) ?? {};
  } catch {
    cache = {};
  }
  memory.set(appId, cache);
  return cache;
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
function schedulePersist(appId: number) {
  if (persistTimer) return;
  persistTimer = setTimeout(async () => {
    persistTimer = null;
    const cache = memory.get(appId);
    if (!cache) return;
    const now = Date.now();
    const entries = Object.entries(cache).filter(([, e]) => now - e.t < TTL_MS);
    entries.sort((a, b) => b[1].t - a[1].t);
    const pruned = Object.fromEntries(entries.slice(0, MAX_ENTRIES_PER_APP));
    memory.set(appId, pruned);
    try {
      await chrome.storage.local.set({ [storageKey(appId)]: pruned });
    } catch {
      /* quota or transient error, memory tier still works */
    }
  }, 1500);
}

async function fetchChunk(appId: number, names: string[]): Promise<PriceMap> {
  const params = new URLSearchParams();
  params.set('app', String(appId));
  for (const n of names) params.append('n', n);
  const resp = await fetch(`${SITE_URL}/api/extension/prices?${params.toString()}`, {
    credentials: 'omit',
    headers: { Accept: 'application/json' },
  });
  if (!resp.ok) {
    if (resp.status === 429 || resp.status >= 500) {
      const wait = retryAfterMs(resp);
      if (wait) backoffMs = Math.max(backoffMs, wait);
      noteFailure(resp.status);
    }
    throw new Error(`prices HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as { prices?: PriceMap; degraded?: boolean; ttl?: number };
  noteSuccess();
  if (data.degraded) {
    // Server shed load: keep what it gave, but don't hold nulls for 15 min.
    backoffUntil = Date.now() + Math.min((data.ttl ?? 60) * 1000, FAIL_TTL_MS);
  }
  return data.prices ?? {};
}

interface Snapshot {
  fields: string[];
  rows: Record<string, Array<number | string | null>>;
  etag: string | null;
  fetchedAt: number;
}

const SNAPSHOT_TTL_MS = 15 * 60 * 1000;
/** Older than this, a snapshot is not worth showing (listing floors drift). */
const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const snapshots = new Map<number, Snapshot>();
const snapshotInflight = new Map<number, Promise<Snapshot | null>>();
const snapshotRetryAt = new Map<number, number>();
const snapshotKey = (appId: number) => `price_snapshot_${appId}`;

async function refreshSnapshot(appId: number, current: Snapshot | null): Promise<Snapshot | null> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (current?.etag) headers['If-None-Match'] = current.etag;
  const resp = await fetch(`${SITE_URL}/api/extension/prices/snapshot?app=${appId}`, { credentials: 'omit', headers });
  if (resp.status === 304 && current) {
    const next = { ...current, fetchedAt: Date.now() };
    snapshots.set(appId, next);
    idbSet(snapshotKey(appId), next).catch(() => {});
    return next;
  }
  if (!resp.ok) {
    const wait = retryAfterMs(resp);
    snapshotRetryAt.set(appId, Date.now() + (wait ?? FAIL_TTL_MS));
    return current;
  }
  const data = (await resp.json()) as { fields?: string[]; rows?: Snapshot['rows'] };
  if (!Array.isArray(data.fields) || !data.rows) return current;
  const next: Snapshot = { fields: data.fields, rows: data.rows, etag: resp.headers.get('ETag'), fetchedAt: Date.now() };
  snapshots.set(appId, next);
  idbSet(snapshotKey(appId), next).catch(() => {});
  return next;
}

/**
 * The game's snapshot, or null when none is usable yet. A stale one is
 * returned at once and refreshed in the background; only a first load waits.
 */
async function getSnapshot(appId: number): Promise<Snapshot | null> {
  let snap = snapshots.get(appId) ?? null;
  if (!snap) {
    try {
      snap = (await idbGet<Snapshot>(snapshotKey(appId))) ?? null;
      if (snap) snapshots.set(appId, snap);
    } catch {
      /* no IndexedDB: the network path still works */
    }
  }
  const age = snap ? Date.now() - snap.fetchedAt : Infinity;
  if (age < SNAPSHOT_TTL_MS) return snap;
  if (Date.now() < (snapshotRetryAt.get(appId) ?? 0)) return age < SNAPSHOT_MAX_AGE_MS ? snap : null;

  let p = snapshotInflight.get(appId);
  if (!p) {
    p = refreshSnapshot(appId, snap)
      .catch((err) => {
        console.warn('[OPNSKIN] price snapshot fetch failed:', err);
        snapshotRetryAt.set(appId, Date.now() + FAIL_TTL_MS);
        return snap;
      })
      .finally(() => snapshotInflight.delete(appId));
    snapshotInflight.set(appId, p);
  }
  if (snap && age < SNAPSHOT_MAX_AGE_MS) return snap;
  const fresh = await p;
  return fresh && Date.now() - fresh.fetchedAt < SNAPSHOT_MAX_AGE_MS ? fresh : null;
}

function decodeRow(fields: string[], row: Array<number | string | null>): PriceEntry {
  const entry: Record<string, number | string | null> = {};
  fields.forEach((f, i) => (entry[f] = row[i] ?? null));
  return entry as unknown as PriceEntry;
}

/**
 * Resolve prices for `names`, serving what's fresh from cache and fetching
 * the rest in chunks. Unknown names come back as null so callers can render
 * "no price" without asking again for 15 minutes.
 */
export async function getPrices(appId: number, names: string[]): Promise<PriceMap> {
  const snap = await getSnapshot(appId);
  if (snap) {
    // The snapshot holds every priced item: a name missing from it has no price.
    const out: PriceMap = {};
    for (const raw of names) {
      const name = raw.trim();
      if (!name) continue;
      const row = snap.rows[name];
      out[name] = row ? decodeRow(snap.fields, row) : null;
    }
    return out;
  }

  const cache = await loadApp(appId);
  const now = Date.now();
  const result: PriceMap = {};
  const missing: string[] = [];

  for (const raw of new Set(names)) {
    const name = raw.trim();
    if (!name) continue;
    const hit = cache[name];
    if (hit && now - hit.t < TTL_MS) result[name] = hit.p;
    else missing.push(name);
  }
  if (missing.length === 0) return result;
  if (inBackoff()) {
    for (const name of missing) result[name] = cache[name]?.p ?? null;
    return result;
  }

  const chunks: string[][] = [];
  for (let i = 0; i < missing.length; i += CHUNK) chunks.push(missing.slice(i, i + CHUNK));

  let index = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, async () => {
    while (index < chunks.length) {
      const chunk = chunks[index++];
      const key = `${appId}:${chunk[0]}:${chunk.length}`;
      let promise = inflight.get(key);
      if (!promise) {
        promise = fetchChunk(appId, chunk).finally(() => inflight.delete(key));
        inflight.set(key, promise);
      }
      try {
        const fetched = await promise;
        for (const name of chunk) {
          const entry = fetched[name] ?? null;
          cache[name] = { p: entry, t: Date.now() };
          result[name] = entry;
        }
      } catch (err) {
        console.warn('[OPNSKIN] price fetch failed:', err);
        if (!inBackoff()) noteFailure();
        // Remember the failure briefly so the next DOM mutation doesn't retry.
        const t = Date.now() - TTL_MS + FAIL_TTL_MS;
        for (const name of chunk) {
          cache[name] = { p: cache[name]?.p ?? null, t };
          if (!(name in result)) result[name] = cache[name].p;
        }
      }
    }
  });
  await Promise.all(workers);
  schedulePersist(appId);
  return result;
}

/**
 * classid_instanceid → market_hash_name, learned from any inventory data that
 * passes through the extension. Lets the trade offers list (which only carries
 * class ids in the DOM) show prices for items we've seen before.
 */
const CLASS_MAP_KEY = (appId: number) => `opnskin_cm_${appId}`;
const CLASS_MAP_MAX = 4000;

export async function addClassMap(appId: number, entries: Record<string, string>): Promise<void> {
  try {
    const key = CLASS_MAP_KEY(appId);
    const stored = await chrome.storage.local.get(key);
    const map = { ...((stored[key] as Record<string, string> | undefined) ?? {}), ...entries };
    const keys = Object.keys(map);
    if (keys.length > CLASS_MAP_MAX) {
      for (const k of keys.slice(0, keys.length - CLASS_MAP_MAX)) delete map[k];
    }
    await chrome.storage.local.set({ [key]: map });
  } catch {
    /* best effort */
  }
}

export async function getClassMap(appId: number, classKeys: string[]): Promise<Record<string, string>> {
  try {
    const key = CLASS_MAP_KEY(appId);
    const stored = await chrome.storage.local.get(key);
    const map = (stored[key] as Record<string, string> | undefined) ?? {};
    const out: Record<string, string> = {};
    for (const k of classKeys) if (map[k]) out[k] = map[k];
    return out;
  } catch {
    return {};
  }
}

/**
 * Daily-low price series, one hour in chrome.storage.local (the server holds
 * the same TTL). Keyed by app, period and name; capped so a browsing session
 * across hundreds of items can't grow the store without bound.
 */
const HISTORY_KEY = 'opnskin_hist';
const HISTORY_TTL_MS = 60 * 60 * 1000;
const HISTORY_MAX = 300;

interface HistoryStore {
  [key: string]: { points: HistoryPoint[]; t: number };
}

let historyMemory: HistoryStore | null = null;

export async function getHistory(appId: number, name: string, period: '7d' | '30d' | '90d' = '30d'): Promise<HistoryPoint[]> {
  const key = `${appId}|${period}|${name}`;
  if (!historyMemory) {
    try {
      historyMemory = ((await chrome.storage.local.get(HISTORY_KEY))[HISTORY_KEY] as HistoryStore | undefined) ?? {};
    } catch {
      historyMemory = {};
    }
  }
  const hit = historyMemory[key];
  if (hit && Date.now() - hit.t < HISTORY_TTL_MS) return hit.points;
  if (inBackoff()) return hit?.points ?? [];

  const params = new URLSearchParams({ app: String(appId), n: name, period });
  const resp = await fetch(`${SITE_URL}/api/extension/history?${params.toString()}`, { credentials: 'omit' });
  if (!resp.ok) {
    if (resp.status === 429 || resp.status >= 500) {
      const wait = retryAfterMs(resp);
      if (wait) backoffMs = Math.max(backoffMs, wait);
      noteFailure(resp.status);
    }
    // Hold the miss briefly so a re-selected item doesn't refetch at once.
    historyMemory[key] = { points: hit?.points ?? [], t: Date.now() - HISTORY_TTL_MS + FAIL_TTL_MS };
    throw new Error(`history HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as { points?: HistoryPoint[] };
  noteSuccess();
  const points = Array.isArray(data.points) ? data.points : [];

  historyMemory[key] = { points, t: Date.now() };
  const keys = Object.keys(historyMemory);
  if (keys.length > HISTORY_MAX) {
    keys.sort((a, b) => historyMemory![a].t - historyMemory![b].t);
    for (const k of keys.slice(0, keys.length - HISTORY_MAX)) delete historyMemory[k];
  }
  chrome.storage.local.set({ [HISTORY_KEY]: historyMemory }).catch(() => {});
  return points;
}
