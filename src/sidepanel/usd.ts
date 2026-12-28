/**
 * The other sites price in USD (their APIs take nothing else), OpnSkin in
 * EUR. The panel shows the other sites' prices in the seller's display
 * currency too, so they compare at a glance, with the USD amount the site
 * actually shows beside it.
 */
import { useEffect, useState } from 'preact/hooks';
import { getRates } from '../core/rates';
import { displaySymbol, formatPrice, getDisplayCurrency, getDisplayRate } from '../core/format';

/** USD per EUR (the site's daily rate), null until known. */
export function useUsdRate(): number | null {
  const [usd, setUsd] = useState<number | null>(null);
  useEffect(() => {
    getRates().then((r) => setUsd(r?.USD && r.USD > 0 ? r.USD : null)).catch(() => {});
  }, []);
  return usd;
}

/** USD cents in the display currency ("0,82 €"), or null without a rate. */
export function usdInDisplay(cents: number, usdPerEur: number | null): string | null {
  return usdPerEur ? formatPrice(cents / 100 / usdPerEur) : null;
}

export const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** The display currency is USD already: no second amount needed. */
export const displayIsUsd = () => getDisplayCurrency() === 'USD';

/**
 * Prices are typed in the display currency and sent in USD: the two ways of
 * converting a typed amount, and back for a field's starting value.
 */
export function displayToUsdCents(typed: string, usdPerEur: number | null): number | null {
  const n = Number(typed.replace(',', '.').replace(/[^\d.]/g, ''));
  if (!usdPerEur || !Number.isFinite(n) || n <= 0) return null;
  const eur = n / getDisplayRate();
  // Rounded up like the OpnSkin floor: typing exactly the OpnSkin price is never "under" it.
  return Math.ceil(eur * usdPerEur * 100 - 1e-6);
}

export function usdCentsToDisplayInput(cents: number, usdPerEur: number | null): string {
  if (!usdPerEur) return '';
  return ((cents / 100 / usdPerEur) * getDisplayRate()).toFixed(2);
}

export { displaySymbol };
