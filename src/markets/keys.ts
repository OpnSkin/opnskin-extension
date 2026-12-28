/**
 * The seller's own API keys for other marketplaces (cross-listing).
 *
 * Where they live, and who can read them:
 * - In the extension's own IndexedDB (origin chrome-extension://<id>), not
 *   in chrome.storage.local: the scripts the extension injects into Steam
 *   pages can read chrome.storage.local, they cannot reach this database. Only
 *   the background worker and the panel can.
 * - Encrypted (AES-GCM) with a key generated in the browser as
 *   non-extractable: its bytes cannot be read back, even by the extension.
 *   This keeps the API keys out of plain text in the browser profile; it is
 *   not a vault against malware running as the user.
 * - Never sent to OpnSkin, never shown again once saved (the panel only gets
 *   getMarketStatus: connected or not, and the account's name), never logged.
 * - Deleted on Disconnect; gone with the extension when it is uninstalled.
 *
 * Only sites whose seller API takes a seller's own key are wired, and the key
 * stays with the seller. Every call is made
 * from here, for the seller's own items. Nothing is scraped and Steam is never
 * driven. Balance, withdrawals, purchases and sales history are
 * never called: each site's file in this folder holds every call made to it.
 */
import { idbDelete, idbGet, idbSet } from '../core/idb';

/** Every site wired, in the order they are shown and asked. */
export const MARKETS = ['csfloat', 'dmarket', 'skins', 'whitemarket'] as const;
export type Market = (typeof MARKETS)[number];

export interface MarketKeys {
  csfloat?: { apiKey: string; user?: string };
  dmarket?: { publicKey: string; secretKey: string; user?: string };
  skins?: { apiKey: string; user?: string };
  whitemarket?: { apiKey: string; user?: string };
}

/** What the panel may know: connected or not, and the account's name. */
export type MarketStatus = Partial<Record<Market, { user: string }>>;

const SEALED = 'market_keys_v1';
const CRYPTO_KEY = 'market_keys_cryptokey';
/** Where the first version kept them (chrome.storage.local, plain): migrated, then erased. */
const LEGACY = 'opnskin_market_keys';

export const MARKET_ORIGINS: Record<Market, string> = {
  csfloat: 'https://csfloat.com/*',
  dmarket: 'https://api.dmarket.com/*',
  skins: 'https://trading-api.skins.com/*',
  whitemarket: 'https://api.white.market/*',
};

export const MARKET_LABEL: Record<Market, string> = { csfloat: 'CSFloat', dmarket: 'DMarket', skins: 'Skins.com', whitemarket: 'White.Market' };

/** Where the seller creates the key. */
export const MARKET_KEY_PAGE: Record<Market, string> = {
  csfloat: 'https://csfloat.com/profile',
  // Account settings, Trading API section (a public and a secret key).
  dmarket: 'https://dmarket.com/',
  skins: 'https://skins.com/user/developers',
  whitemarket: 'https://white.market/',
};

/**
 * The games each site lists straight from the seller's Steam inventory, read
 * in their API contracts on 2026-12-26: CS2 only, everywhere. DMarket does sell
 * Dota 2, Rust and TF2, but only once the item is in its bots' hands ("P2P
 * offers are CS2-only"), where OpnSkin could no longer deliver it.
 */
const MARKET_GAMES: Record<Market, readonly string[]> = { csfloat: ['cs2'], dmarket: ['cs2'], skins: ['cs2'], whitemarket: ['cs2'] };
export const takesGame = (m: Market, game: string): boolean => MARKET_GAMES[m].includes(game);

/** The site's own extension, where it takes listings only from sellers who have it. */
export const MARKET_CLIENT: Partial<Record<Market, string>> = {
  whitemarket: 'https://chromewebstore.google.com/detail/whitemarket-p2p/nmhlelecingbfbddckdhblhnejhocppc',
};

async function cryptoKey(): Promise<CryptoKey> {
  const existing = await idbGet<CryptoKey>(CRYPTO_KEY);
  if (existing) return existing;
  const k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  await idbSet(CRYPTO_KEY, k);
  return k;
}

async function seal(keys: MarketKeys): Promise<void> {
  if (!MARKETS.some((m) => keys[m])) {
    await idbDelete(SEALED);
    return;
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await cryptoKey(), new TextEncoder().encode(JSON.stringify(keys)));
  await idbSet(SEALED, { iv, data: new Uint8Array(data) });
}

async function unseal(): Promise<MarketKeys> {
  const sealed = await idbGet<{ iv: Uint8Array<ArrayBuffer>; data: Uint8Array<ArrayBuffer> }>(SEALED);
  if (!sealed) return {};
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.iv }, await cryptoKey(), sealed.data);
    return JSON.parse(new TextDecoder().decode(plain)) as MarketKeys;
  } catch {
    // Unreadable (its crypto key lost): treated as disconnected, the seller connects again.
    return {};
  }
}

let migrated = false;

async function migrate(): Promise<void> {
  if (migrated) return;
  migrated = true;
  try {
    const legacy = (await chrome.storage.local.get(LEGACY))[LEGACY] as MarketKeys | undefined;
    if (!legacy) return;
    if (legacy.csfloat || legacy.dmarket) await seal({ ...(await unseal()), ...legacy });
    await chrome.storage.local.remove(LEGACY);
  } catch {
    migrated = false;
  }
}

/** The keys themselves: for the marketplace clients only (background, listing), never for display. */
export async function getMarketKeys(): Promise<MarketKeys> {
  await migrate();
  return unseal();
}

export async function getMarketStatus(): Promise<MarketStatus> {
  const k = await getMarketKeys();
  const out: MarketStatus = {};
  for (const m of MARKETS) if (k[m]) out[m] = { user: k[m].user ?? MARKET_LABEL[m] };
  return out;
}

export async function setMarketKey<M extends Market>(market: M, value: MarketKeys[M] | null): Promise<void> {
  const all = await getMarketKeys();
  if (value) all[market] = value;
  else delete all[market];
  await seal(all);
}

/** The markets with a key and the host permission to call them. */
export async function connectedMarkets(): Promise<Market[]> {
  const keys = await getMarketKeys();
  const out: Market[] = [];
  for (const m of MARKETS) {
    if (!keys[m]) continue;
    const granted = await chrome.permissions.contains({ origins: [MARKET_ORIGINS[m]] }).catch(() => false);
    if (granted) out.push(m);
  }
  return out;
}
