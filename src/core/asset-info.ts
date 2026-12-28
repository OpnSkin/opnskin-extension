/**
 * Per-asset float and paint seed, resolved in the background service worker.
 *
 * Two sources, cheapest first, both free of any third-party float service:
 *
 *  1. Steam's own inventory JSON. Since 2025 it carries `asset_properties`
 *     (Wear Rating, Pattern Template) for CS2 items. Read through
 *     steam-inventory, one shared paged fetch per account held ten minutes.
 *  2. OpnSkin's `/api/extension/item-info`, the InventoryCache the extension
 *     itself filled at sync time. Covers items Steam didn't annotate (another
 *     account's items on a trade page, mostly) when that account has synced
 *     with OpnSkin before.
 *
 * Steam's endpoint is throttled hard and can take many seconds. We wait for
 * it at most STEAM_WAIT_MS, then answer from OpnSkin; a Steam read that lands
 * later still fills the cache for the next render.
 *
 * Only CS2 (730) has a float; every other app answers with an empty map at
 * once.
 */

import { SITE_URL } from '../config';
import type { AssetInfo, AssetInfoMap } from './messages';
import { loadSteamInventory } from './steam-inventory';

const TTL_MS = 10 * 60 * 1000;
const FAIL_TTL_MS = 2 * 60 * 1000;
const OPNSKIN_CHUNK = 60;
const STEAM_WAIT_MS = 2500;

interface AccountCache {
  /** assetid → info; a null entry means "asked both sources, nothing". */
  items: Record<string, AssetInfo | null>;
  /** When the Steam JSON was last read (0 = never, or failed and expired). */
  steamAt: number;
  steamOk: boolean;
}

const memory = new Map<string, AccountCache>();
const inflightSteam = new Map<string, Promise<void>>();

const key = (appId: number, steamId: string) => `${appId}:${steamId}`;
const storageKey = (appId: number, steamId: string) => `opnskin_ai_${appId}_${steamId}`;

async function load(appId: number, steamId: string): Promise<AccountCache> {
  const k = key(appId, steamId);
  let cache = memory.get(k);
  if (cache) return cache;
  try {
    const stored = await chrome.storage.session.get(storageKey(appId, steamId));
    cache = (stored[storageKey(appId, steamId)] as AccountCache | undefined) ?? { items: {}, steamAt: 0, steamOk: false };
  } catch {
    cache = { items: {}, steamAt: 0, steamOk: false };
  }
  memory.set(k, cache);
  return cache;
}

function persist(appId: number, steamId: string, cache: AccountCache) {
  chrome.storage.session.set({ [storageKey(appId, steamId)]: cache }).catch(() => {});
}

async function ensureSteam(appId: number, steamId: string, cache: AccountCache): Promise<void> {
  const now = Date.now();
  const ttl = cache.steamOk ? TTL_MS : FAIL_TTL_MS;
  if (cache.steamAt && now - cache.steamAt < ttl) return;
  const k = key(appId, steamId);
  let p = inflightSteam.get(k);
  if (!p) {
    // The shared read: the inventory summary on the same page reuses it.
    p = loadSteamInventory(steamId, appId)
      .then((inv) => {
        cache.steamOk = inv.status === 'ok';
        for (const [id, info] of Object.entries(inv.props)) cache.items[id] = info;
        // May land after getAssetInfo stopped waiting: persist on its own.
        persist(appId, steamId, cache);
      })
      .finally(() => {
        cache.steamAt = Date.now();
        inflightSteam.delete(k);
      });
    inflightSteam.set(k, p);
  }
  await p;
}

async function readOpnskin(appId: number, steamId: string, assetIds: string[]): Promise<AssetInfoMap> {
  const out: AssetInfoMap = {};
  for (let i = 0; i < assetIds.length; i += OPNSKIN_CHUNK) {
    const chunk = assetIds.slice(i, i + OPNSKIN_CHUNK);
    const params = new URLSearchParams({ app: String(appId), steamId });
    for (const a of chunk) params.append('a', a);
    const resp = await fetch(`${SITE_URL}/api/extension/item-info?${params.toString()}`, { credentials: 'omit' });
    if (!resp.ok) throw new Error(`item-info HTTP ${resp.status}`);
    const data = (await resp.json()) as { items?: AssetInfoMap };
    Object.assign(out, data.items ?? {});
  }
  return out;
}

export async function getAssetInfo(appId: number, steamId: string, assetIds: string[]): Promise<AssetInfoMap> {
  const result: AssetInfoMap = {};
  if (appId !== 730 || !/^7656119\d{10}$/.test(steamId)) return result;
  const ids = Array.from(new Set(assetIds.map((a) => String(a).trim()).filter((a) => /^\d{1,20}$/.test(a))));
  if (ids.length === 0) return result;

  const cache = await load(appId, steamId);
  await Promise.race([
    ensureSteam(appId, steamId, cache),
    new Promise<void>((resolve) => setTimeout(resolve, STEAM_WAIT_MS)),
  ]);

  const missing: string[] = [];
  for (const id of ids) {
    const hit = cache.items[id];
    if (hit) result[id] = hit;
    else if (hit === undefined) missing.push(id);
  }

  if (missing.length > 0) {
    try {
      const fetched = await readOpnskin(appId, steamId, missing);
      for (const id of missing) {
        const entry = fetched[id];
        if (entry && (entry.f !== null || entry.p !== null)) {
          cache.items[id] = entry;
          result[id] = entry;
        } else {
          cache.items[id] = null;
        }
      }
    } catch (err) {
      console.warn('[OPNSKIN] item-info unavailable:', err);
    }
  }
  persist(appId, steamId, cache);
  return result;
}
