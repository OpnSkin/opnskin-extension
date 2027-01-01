/**
 * The panel's data cache: show the last known value at once, ask the server
 * only when it is older than its TTL, never twice at the same time.
 *
 * Why: the panel's screens unmount when you switch between them, and each
 * remount used to re-ask the server for the balance, the inventory, the
 * listings, the fee… A return to the wallet showed blanks while they came
 * back, and every tab switch cost the site a handful of requests.
 *
 * Values live in memory while the panel is open, and the small ones are also
 * kept in storage.session (cleared with the browser) so a reopened panel
 * draws at once instead of waiting on the network.
 */

import { useEffect, useRef, useState } from 'preact/hooks';

interface Entry<T> {
  value: T;
  at: number;
}

const mem = new Map<string, Entry<unknown>>();
const inflight = new Map<string, Promise<unknown>>();
const SESSION_PREFIX = 'sp_cache:';

/** TTLs, in one place so the cost of the panel is easy to read. */
export const TTL = {
  state: 20_000, // trades to do, escrow, settings (CP_GET_POPUP_STATE)
  wallet: 60_000, // /api/wallet/overview, the heaviest read
  inventory: 5 * 60_000, // /api/inventory/sell: a server snapshot that changes on sync only
  listings: 30_000, // /api/offers/mine/ids
  fee: 10 * 60_000, // /api/user/fee-preview
  marketPrices: 15 * 60_000, // /api/extension/market-prices, once per selection
  picks: 10 * 60_000, // Top picks: prices + up to 12 buy-order lookups
} as const;

export function peek<T>(key: string): T | undefined {
  return mem.get(key)?.value as T | undefined;
}

/** Restore what the last panel session left, before the first render needs it. */
export async function warmFromSession(keys: string[]): Promise<void> {
  try {
    const stored = await chrome.storage.session.get(keys.map((k) => SESSION_PREFIX + k));
    for (const k of keys) {
      const e = stored[SESSION_PREFIX + k] as Entry<unknown> | undefined;
      if (e && !mem.has(k)) mem.set(k, e);
    }
  } catch {
    /* memory only */
  }
}

export async function cached<T>(key: string, ttl: number, fn: () => Promise<T>, opts: { force?: boolean; persist?: boolean } = {}): Promise<T> {
  const hit = mem.get(key) as Entry<T> | undefined;
  if (!opts.force && hit && Date.now() - hit.at < ttl) return hit.value;
  const pending = inflight.get(key) as Promise<T> | undefined;
  if (pending) return pending;
  const p = fn()
    .then((value) => {
      const entry = { value, at: Date.now() };
      mem.set(key, entry);
      if (opts.persist) chrome.storage.session.set({ [SESSION_PREFIX + key]: entry }).catch(() => {});
      return value;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** Drop entries after a write that changes them (a listing created, a price changed…). */
export function invalidate(...keys: string[]): void {
  for (const k of keys) {
    for (const key of [...mem.keys()]) if (key === k || key.startsWith(`${k}:`)) mem.delete(key);
  }
}

/**
 * The hook: the cached value on the first render (no blank), refreshed in the
 * background when stale. `reload(true)` forces a fetch.
 */
export function useCached<T>(key: string, ttl: number, fn: () => Promise<T>, persist = false) {
  const [data, setData] = useState<T | undefined>(() => peek<T>(key));
  const [error, setError] = useState<unknown>(null);
  const shown = useRef(key);
  shown.current = key;
  const run = (force = false) =>
    cached(key, ttl, fn, { force, persist })
      .then((v) => {
        if (shown.current !== key) return; // another key meanwhile: this answer is not its
        setData(v);
        setError(null);
      })
      .catch(setError);
  useEffect(() => {
    setData(peek<T>(key));
    run();
  }, [key]);
  return { data, error, reload: (force = true) => run(force) };
}

/** Everything: the OpnSkin or Steam account changed. */
export function invalidateAll(): void {
  mem.clear();
  chrome.storage.session
    .get(null)
    .then((all) => chrome.storage.session.remove(Object.keys(all).filter((k) => k.startsWith(SESSION_PREFIX))))
    .catch(() => {});
}
