/**
 * Exchange rates (EUR base), from the site's own rates endpoint. Cached six
 * hours in chrome.storage.local; the site itself refreshes them daily, so
 * anything tighter would just be extra requests.
 */

import { SITE_URL } from '../config';
import { getSettings } from './settings';

const KEY = 'opnskin_rates';
const TTL_MS = 6 * 60 * 60 * 1000;

interface Stored {
  rates: Record<string, number>;
  at: number;
}

let memory: Stored | null = null;
let failedUntil = 0;

export async function getRates(): Promise<Record<string, number>> {
  const now = Date.now();
  if (memory && now - memory.at < TTL_MS) return memory.rates;
  try {
    const stored = (await chrome.storage.local.get(KEY))[KEY] as Stored | undefined;
    if (stored && now - stored.at < TTL_MS) {
      memory = stored;
      return stored.rates;
    }
  } catch {
    /* fall through to fetch */
  }
  if (now < failedUntil) return memory?.rates ?? { EUR: 1 };
  try {
    const resp = await fetch(`${SITE_URL}/api/currency/rates`, { credentials: 'omit' });
    if (!resp.ok) throw new Error(`rates HTTP ${resp.status}`);
    const data = (await resp.json()) as { rates?: Record<string, number> };
    if (data.rates && typeof data.rates === 'object') {
      memory = { rates: { EUR: 1, ...data.rates }, at: now };
      chrome.storage.local.set({ [KEY]: memory }).catch(() => {});
      return memory.rates;
    }
  } catch (err) {
    failedUntil = now + 10 * 60 * 1000;
    console.warn('[OPNSKIN] rates unavailable, showing EUR:', err);
  }
  return memory?.rates ?? { EUR: 1 };
}

/** The user's display currency and its EUR rate, for content scripts and the popup. */
export async function getDisplayCurrency(): Promise<{ currency: string; rate: number }> {
  const settings = await getSettings();
  if (settings.currency === 'EUR') return { currency: 'EUR', rate: 1 };
  const rates = await getRates();
  const rate = rates[settings.currency];
  return rate && rate > 0 ? { currency: settings.currency, rate } : { currency: 'EUR', rate: 1 };
}
