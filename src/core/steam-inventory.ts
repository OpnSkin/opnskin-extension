/**
 * One public Steam inventory, read once and shared.
 *
 * Both the float lookup (asset-info) and the inventory summary need the same
 * JSON from steamcommunity.com/inventory/<id>/<app>/2. This module makes the
 * paged fetch, keeps a compact copy for ten minutes (two on failure) in
 * session storage, and hands the same object to every caller, so a profile
 * visit or a trade page costs Steam one read per account, not one per
 * feature.
 *
 * Public inventories only: a 403 (private) or 429 (Steam throttling) is
 * remembered as such and never retried within the failure window.
 */

import type { SteamAssetProperty, SteamInventoryPage } from '../steam/steam-types';
export interface SteamInventoryItem {
  /** assetid */
  a: string;
  /** market_hash_name */
  n: string;
  /** tradable */
  t: boolean;
  /** marketable */
  m: boolean;
}

export interface SteamInventory {
  status: 'ok' | 'private' | 'throttled' | 'error';
  items: SteamInventoryItem[];
  /** assetid → { f: float, p: paint seed } where Steam attached them. */
  props: Record<string, { f: number | null; p: number | null }>;
  /** Steam's own total; larger than items.length when we stopped paging. */
  total: number;
  at: number;
}

const TTL_MS = 10 * 60 * 1000;
const FAIL_TTL_MS = 2 * 60 * 1000;
const PAGE_CAP = 6; // 6 × 2000 assets; beyond that we stop rather than hammer Steam
/** Steam's inventory endpoint can hang under load; a page slower than this counts as an error. */
const PAGE_TIMEOUT_MS = 10_000;

const memory = new Map<string, SteamInventory>();
const inflight = new Map<string, Promise<SteamInventory>>();
const key = (steamId: string, appId: number) => `opnskin_si_${appId}_${steamId}`;

function numberProp(props: SteamAssetProperty[], name: string): number | null {
  const hit = props.find((p) => p?.name === name);
  if (!hit) return null;
  const raw = hit.float_value ?? hit.int_value;
  const n = typeof raw === 'string' ? Number(raw) : raw;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

async function read(steamId: string, appId: number): Promise<SteamInventory> {
  const base = `https://steamcommunity.com/inventory/${steamId}/${appId}/2?l=english&count=2000`;
  const out: SteamInventory = { status: 'ok', items: [], props: {}, total: 0, at: Date.now() };
  const descs = new Map<string, { n: string; t: boolean; m: boolean }>();
  let start: string | undefined;
  let more = true;
  let pages = 0;
  while (more && pages < PAGE_CAP) {
    pages++;
    const resp = await fetch(start ? `${base}&start_assetid=${start}` : base, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
    if (resp.status === 403 || resp.status === 401) return { ...out, status: 'private' };
    if (resp.status === 429) return { ...out, status: 'throttled' };
    if (!resp.ok) return { ...out, status: 'error' };
    const page: SteamInventoryPage | null = await resp.json();
    if (page?.success === false || (page?.error && !page?.assets)) return { ...out, status: 'private' };
    for (const d of page?.descriptions ?? []) {
      if (d?.classid && d?.market_hash_name) {
        descs.set(`${d.classid}_${d.instanceid ?? '0'}`, { n: String(d.market_hash_name), t: !!d.tradable, m: !!d.marketable });
      }
    }
    for (const a of page?.assets ?? []) {
      const d = descs.get(`${a.classid}_${a.instanceid ?? '0'}`) ?? descs.get(`${a.classid}_0`);
      if (!d) continue;
      out.items.push({ a: String(a.assetid), n: d.n, t: d.t, m: d.m });
    }
    for (const entry of page?.asset_properties ?? []) {
      const id = String(entry?.assetid ?? '');
      const props = entry?.asset_properties;
      if (!id || !Array.isArray(props)) continue;
      const f = numberProp(props, 'Wear Rating');
      const p = numberProp(props, 'Pattern Template');
      if (f !== null || p !== null) out.props[id] = { f, p };
    }
    out.total = Number(page?.total_inventory_count ?? out.items.length) || out.items.length;
    more = !!page?.more_items || !!page?.more;
    start = page?.last_assetid;
    if (!start) break;
  }
  return out;
}

export async function loadSteamInventory(steamId: string, appId: number): Promise<SteamInventory> {
  const k = key(steamId, appId);
  const now = Date.now();
  let hit = memory.get(k);
  if (!hit) {
    try {
      hit = (await chrome.storage.session.get(k))[k] as SteamInventory | undefined;
      if (hit) memory.set(k, hit);
    } catch {
      /* no session store */
    }
  }
  if (hit && now - hit.at < (hit.status === 'ok' ? TTL_MS : FAIL_TTL_MS)) return hit;

  let p = inflight.get(k);
  if (!p) {
    p = read(steamId, appId)
      .catch((err): SteamInventory => {
        console.warn('[OPNSKIN] Steam inventory read failed:', err);
        return { status: 'error', items: [], props: {}, total: 0, at: Date.now() };
      })
      .then((inv) => {
        memory.set(k, inv);
        chrome.storage.session.set({ [k]: inv }).catch(() => {});
        return inv;
      })
      .finally(() => inflight.delete(k));
    inflight.set(k, p);
  }
  return p;
}

/**
 * The account's own items still under Steam's 7-day trade protection
 * (context 16, absent from the normal inventory), counted by market hash name.
 * CS2 only: the other games have no such context.
 * Null when Steam did not answer (rate limit, timeout): not the same as none.
 */
export async function protectedHoldings(steamId: string, appId = 730): Promise<Record<string, number> | null> {
  if (appId !== 730) return {};
  let page: SteamInventoryPage | null;
  try {
    const resp = await fetch(`https://steamcommunity.com/inventory/${steamId}/730/16?l=english&count=2000`, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
    if (resp.status === 429) return null;
    if (!resp.ok) return {}; // no protected context on this account
    page = await resp.json();
  } catch {
    return null;
  }
  const out: Record<string, number> = {};
  const names = new Map<string, string>();
  for (const d of page?.descriptions ?? []) if (d?.classid && d?.market_hash_name) names.set(`${d.classid}_${d.instanceid ?? '0'}`, String(d.market_hash_name));
  for (const a of page?.assets ?? []) {
    const n = names.get(`${a.classid}_${a.instanceid ?? '0'}`);
    if (n) out[n] = (out[n] ?? 0) + (Number(a.amount) > 0 ? Number(a.amount) : 1);
  }
  return out;
}
