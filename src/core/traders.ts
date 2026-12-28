/**
 * Who is behind a Steam trade offer, resolved in the background worker from
 * `/api/extension/traders`: OpnSkin membership and public shop facts, plus
 * the Steam account's creation date. Held for thirty minutes per account so
 * the offers list, which re-renders on every DOM change, asks once.
 */

import { SITE_URL } from '../config';
import type { TraderInfo, TraderMap } from './messages';

const TTL_MS = 30 * 60 * 1000;
const FAIL_TTL_MS = 2 * 60 * 1000;
const CHUNK = 20;
const STORAGE_KEY = 'opnskin_traders';
const MAX = 400;

interface Store {
  [steamId: string]: { t: TraderInfo | null; at: number };
}

let memory: Store | null = null;
const inflight = new Map<string, Promise<TraderMap>>();

async function load(): Promise<Store> {
  if (memory) return memory;
  try {
    memory = ((await chrome.storage.session.get(STORAGE_KEY))[STORAGE_KEY] as Store | undefined) ?? {};
  } catch {
    memory = {};
  }
  return memory;
}

function persist(store: Store) {
  const keys = Object.keys(store);
  if (keys.length > MAX) {
    keys.sort((a, b) => store[a].at - store[b].at);
    for (const k of keys.slice(0, keys.length - MAX)) delete store[k];
  }
  chrome.storage.session.set({ [STORAGE_KEY]: store }).catch(() => {});
}

async function fetchChunk(ids: string[]): Promise<TraderMap> {
  const params = new URLSearchParams();
  for (const id of ids) params.append('s', id);
  const resp = await fetch(`${SITE_URL}/api/extension/traders?${params.toString()}`, { credentials: 'omit' });
  if (!resp.ok) throw new Error(`traders HTTP ${resp.status}`);
  const data = (await resp.json()) as { traders?: TraderMap };
  return data.traders ?? {};
}

export async function getTraders(steamIds: string[]): Promise<TraderMap> {
  const store = await load();
  const now = Date.now();
  const result: TraderMap = {};
  const missing: string[] = [];
  for (const raw of new Set(steamIds)) {
    const id = String(raw).trim();
    if (!/^7656119\d{10}$/.test(id)) continue;
    const hit = store[id];
    if (hit && now - hit.at < (hit.t ? TTL_MS : FAIL_TTL_MS)) {
      if (hit.t) result[id] = hit.t;
    } else missing.push(id);
  }
  for (let i = 0; i < missing.length; i += CHUNK) {
    const chunk = missing.slice(i, i + CHUNK);
    const key = chunk.join(',');
    let p = inflight.get(key);
    if (!p) {
      p = fetchChunk(chunk).finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    try {
      const fetched = await p;
      for (const id of chunk) {
        const t = fetched[id] ?? null;
        store[id] = { t, at: Date.now() };
        if (t) result[id] = t;
      }
    } catch (err) {
      console.warn('[OPNSKIN] traders unavailable:', err);
      for (const id of chunk) store[id] = { t: null, at: Date.now() };
    }
  }
  persist(store);
  return result;
}
