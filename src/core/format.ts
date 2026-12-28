/**
 * Price formatting shared by the popup and the in-page badges.
 *
 * Prices travel as euros (the database's currency). Display currency and its
 * EUR rate are set once per script from the background (`setDisplayCurrency`)
 * and every formatter converts on the way out.
 */

export const CURRENCIES = ['EUR', 'USD', 'GBP', 'PLN', 'SEK', 'DKK', 'CNY', 'BRL', 'TRY', 'RUB', 'UAH'] as const;
export type Currency = (typeof CURRENCIES)[number];

let currency: Currency = 'EUR';
let rate = 1;
let full: Intl.NumberFormat | null = null;
let compact: Intl.NumberFormat | null = null;

function locale(): string {
  try {
    return chrome.i18n.getUILanguage() || 'en';
  } catch {
    return 'en';
  }
}

export function setDisplayCurrency(code: string, eurRate: number): void {
  const next = (CURRENCIES as readonly string[]).includes(code) ? (code as Currency) : 'EUR';
  const nextRate = Number.isFinite(eurRate) && eurRate > 0 ? eurRate : 1;
  if (next === currency && nextRate === rate) return;
  currency = next;
  rate = nextRate;
  full = null;
  compact = null;
}

export function getDisplayCurrency(): Currency {
  return currency;
}

/** EUR to display-currency rate (1 for EUR). */
export function getDisplayRate(): number {
  return rate;
}

/** The display currency's symbol ("€", "$", "zł"…), for an input's prefix. */
export function displaySymbol(): string {
  try {
    return new Intl.NumberFormat(locale(), { style: 'currency', currency }).formatToParts(0).find((p) => p.type === 'currency')?.value ?? currency;
  } catch {
    return currency;
  }
}

export function formatPrice(eur: number): string {
  if (!full) full = new Intl.NumberFormat(locale(), { style: 'currency', currency });
  return full.format(eur * rate);
}

/** Badge variant: no decimals above 100 so a 96px tile stays readable. */
export function formatPriceCompact(eur: number): string {
  const value = eur * rate;
  if (value >= 100) {
    if (!compact) compact = new Intl.NumberFormat(locale(), { style: 'currency', currency, maximumFractionDigits: 0 });
    return compact.format(value);
  }
  return formatPrice(eur);
}

export function formatPercent(delta: number, digits = 1): string {
  const pct = delta * 100;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(Math.abs(pct) >= 10 ? 0 : digits)}%`;
}

export function t(key: string, fallback: string, substitutions?: string[]): string {
  try {
    const msg = chrome.i18n.getMessage(key, substitutions);
    return msg || fallback;
  } catch {
    return fallback;
  }
}
