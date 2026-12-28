/**
 * Message contracts for the companion features. The trade assistant keeps its
 * own message types in utils/types.ts; these are additive and all prefixed
 * CP_ so the two never collide in the background switch.
 */

import type { CompanionSettings } from './settings';
import { setDisplayCurrency } from './format';

/** One item's prices as served by /api/extension/prices. Null = unknown item. */
export interface PriceEntry {
  /** Cash price (third-party market), the site's reference. */
  c: number | null;
  /** Steam Market latest sell price. */
  s: number | null;
  /** Steam safe price. */
  f: number | null;
  /** Units sold on Steam over the last 7 days. */
  v: number | null;
  /** Lowest AVAILABLE listing on OpnSkin. */
  o: number | null;
  /** Id of that listing, for a deep link to /marketplace/<game>/skin/<i>. */
  i?: string | null;
  /** 24h change of the cash price, as a fraction. */
  d: number | null;
}

export type PriceMap = Record<string, PriceEntry | null>;

/** Float and paint seed of one asset, when known. */
export interface AssetInfo {
  f: number | null;
  p: number | null;
}
export type AssetInfoMap = Record<string, AssetInfo>;

/** The other party of a trade, as /api/extension/traders describes them. */
export interface TraderInfo {
  member: boolean;
  sales: number;
  verified: boolean;
  /** ISO date the OpnSkin account was created; members only. */
  since: string | null;
  /** Shop handle for /store/<store>, when the member opened one. */
  store: string | null;
  /** Steam account creation, unix seconds; null when Steam hides it. */
  created: number | null;
}
export type TraderMap = Record<string, TraderInfo>;

/** Someone's inventory, valued: the profile strip and the trade page use it. */
export interface InventorySummary {
  status: 'ok' | 'private' | 'throttled' | 'error';
  /** Items we read (Steam pages at 2000; we stop after 12000). */
  count: number;
  /** Steam's own total for the inventory. */
  total: number;
  priced: number;
  value: number;
  tradableValue: number;
  top: Array<{ name: string; price: number; count: number }>;
  at: number;
}

/** One daily-low point of the price series (EUR, YYYY-MM-DD). */
export interface HistoryPoint {
  p: number;
  d: string;
}

export interface InventoryValueSnapshot {
  appId: number;
  /** Whose inventory: a Steam account switch drops another account's value. */
  steamId?: string | null;
  count: number;
  priced: number;
  total: number;
  at: number;
}

export type CompanionMessage =
  | { type: 'CP_GET_PRICES'; appId: number; names: string[] }
  | { type: 'CP_GET_SETTINGS' }
  | { type: 'CP_SET_SETTINGS'; patch: Partial<CompanionSettings> }
  | { type: 'CP_REPORT_INVENTORY_VALUE'; snapshot: InventoryValueSnapshot }
  | { type: 'CP_REFRESH_INVENTORY_VALUE'; appId?: number }
  | { type: 'CP_GET_VALUE'; appId: number }
  | { type: 'CP_CLASS_MAP_ADD'; appId: number; entries: Record<string, string> }
  | { type: 'CP_CLASS_MAP_GET'; appId: number; classKeys: string[] }
  | { type: 'CP_GET_POPUP_STATE' }
  | { type: 'CP_GET_CURRENCY' }
  | { type: 'CP_GET_HISTORY'; appId: number; name: string; period?: '7d' | '30d' | '90d' }
  | { type: 'CP_GET_ASSET_INFO'; appId: number; steamId: string; assetIds: string[] }
  | { type: 'CP_GET_TRADERS'; steamIds: string[] }
  | { type: 'CP_GET_INVENTORY_SUMMARY'; steamId: string; appId: number };

export const SUPPORTED_APPS: Record<number, { game: string; label: string; contextId: string }> = {
  730: { game: 'cs2', label: 'CS2', contextId: '2' },
  570: { game: 'dota2', label: 'Dota 2', contextId: '2' },
  252490: { game: 'rust', label: 'Rust', contextId: '2' },
  440: { game: 'tf2', label: 'TF2', contextId: '2' },
};

/** Steam's 32-bit account id (data-miniprofile) to a SteamID64. */
export function accountIdToSteamId64(accountId: string | number): string | null {
  const n = Number(accountId);
  if (!Number.isFinite(n) || n <= 0) return null;
  return (BigInt('76561197960265728') + BigInt(Math.floor(n))).toString();
}

export function isSupportedApp(appId: number): boolean {
  return Object.prototype.hasOwnProperty.call(SUPPORTED_APPS, appId);
}

/** Pick the headline price according to the user's preference. */
export function headlinePrice(entry: PriceEntry | null | undefined, source: 'cash' | 'steam'): number | null {
  if (!entry) return null;
  if (source === 'steam') return entry.s ?? entry.c ?? null;
  return entry.c ?? entry.s ?? null;
}

export function secondaryPrice(entry: PriceEntry | null | undefined, source: 'cash' | 'steam'): number | null {
  if (!entry) return null;
  return source === 'steam' ? entry.c : entry.s;
}

export function sendCompanion<T = any>(message: CompanionMessage): Promise<T> {
  return chrome.runtime.sendMessage(message);
}

/**
 * Content-script bootstrap: pull the display currency once, and again when
 * settings change. Formatting stays synchronous afterwards.
 */
export async function applyDisplayCurrency(): Promise<void> {
  try {
    const { currency, rate } = await sendCompanion<{ currency: string; rate: number }>({ type: 'CP_GET_CURRENCY' });
    setDisplayCurrency(currency, rate);
  } catch {
    /* EUR stays */
  }
}
