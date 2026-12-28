/** Isolated-world side of the main-world bridge. */

export interface BridgeItem {
  assetid: string;
  appid: number;
  contextid: string;
  classid: string;
  instanceid: string;
  name: string;
  marketable: boolean;
  tradable: boolean;
  /** ISO date Steam gave for the end of the trade hold, null when tradable. */
  tradableAfter: string | null;
  /** Wear rating when Steam attached asset properties to the page; null otherwise. */
  float: number | null;
  /** Paint seed ("Pattern Template") under the same condition. */
  paintSeed: number | null;
  /** CS2 inspect link with Steam's placeholders filled; null outside CS2. */
  inspectLink: string | null;
}

export interface BridgeInventory {
  appid: number;
  contextid: string;
  /** Steam ID64 of the inventory's owner, when the page exposes it. */
  steamId: string | null;
  /** The signed-in user's own inventory (not a profile they are visiting). */
  isOwn: boolean;
  items: BridgeItem[];
  fullyLoaded: boolean;
  total: number;
}

export interface BridgeTrade {
  me: BridgeItem[];
  them: BridgeItem[];
  mySteamId: string | null;
  theirSteamId: string | null;
}

export interface BridgeMarket {
  listings: Array<{ listingId: string; inspectLink: string | null; name: string | null }>;
}

let seq = 0;
const pending = new Map<number, (data: any) => void>();
let listening = false;

function ensureListener() {
  if (listening) return;
  listening = true;
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.type !== 'OPNSKIN_CP_RES') return;
    const resolve = pending.get(msg.id);
    if (!resolve) return;
    pending.delete(msg.id);
    resolve(msg.data);
  });
}

function ask<T>(kind: 'inventory' | 'trade' | 'market', timeoutMs = 1500): Promise<T | null> {
  ensureListener();
  const id = ++seq;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve(null);
    }, timeoutMs);
    pending.set(id, (data) => {
      clearTimeout(timer);
      resolve(data && !data.error ? (data as T) : null);
    });
    window.postMessage({ type: 'OPNSKIN_CP_REQ', id, kind }, '*');
  });
}

export const readInventory = () => ask<BridgeInventory>('inventory');
export const readTrade = () => ask<BridgeTrade>('trade');
export const readMarket = () => ask<BridgeMarket>('market');
