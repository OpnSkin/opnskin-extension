/**
 * The account's own trade restriction, for the Steam pages. Steam tells only
 * the account itself (its trade page, read by steam/trade-eligibility.ts), so
 * it shows on the user's own profile and never on someone else's.
 */
import type { EligibilityReading } from '../steam/trade-eligibility';

/** Last account reading (written by steam/trade-eligibility.ts). */
export const ACCOUNT_READING_KEY = 'opnskin_trade_eligibility';
/** Readings come every 6 h while the browser is open: an older one says nothing about today. */
const FRESH_MS = 24 * 60 * 60 * 1000;

export type StoredReading = EligibilityReading & { at: number };

/** Steam's message when it blocks this account's trades, null otherwise. */
export function ownTradeBlock(reading: StoredReading | null | undefined, steamId: string, now = Date.now()): string | null {
  if (!reading || reading.sessionSteamId !== steamId || now - reading.at > FRESH_MS) return null;
  // A new-device lock is about this browser, not the account.
  if (reading.canTrade || reading.blocker !== 'self' || reading.reason === 'NEW_DEVICE') return null;
  return reading.message ?? '';
}

export async function readOwnTradeBlock(steamId: string): Promise<string | null> {
  const store = await chrome.storage.local.get(ACCOUNT_READING_KEY);
  return ownTradeBlock(store[ACCOUNT_READING_KEY] as StoredReading | undefined, steamId);
}
