/**
 * The CS2 wear strip, the same scale and colours as the site's `wear-scale.ts`
 * (brand hue 225 at 87%, the two worn segments in red). Kept as a copy on
 * purpose: the extension bundle can't import the site's code.
 */

const blue = (l: number) => `hsl(225, 87%, ${l}%)`;

export type WearLabel = 'FN' | 'MW' | 'FT' | 'WW' | 'BS';

export const WEAR_SEGMENTS: ReadonlyArray<{ min: number; max: number; color: string; label: WearLabel }> = [
  { min: 0.0, max: 0.07, color: blue(30), label: 'FN' },
  { min: 0.07, max: 0.15, color: blue(42), label: 'MW' },
  { min: 0.15, max: 0.38, color: blue(58), label: 'FT' },
  { min: 0.38, max: 0.45, color: 'hsl(0, 70%, 60%)', label: 'WW' },
  { min: 0.45, max: 1.0, color: 'hsl(0, 100%, 40%)', label: 'BS' },
];

export const WEAR_NAMES: Record<WearLabel, string> = {
  FN: 'Factory New',
  MW: 'Minimal Wear',
  FT: 'Field-Tested',
  WW: 'Well-Worn',
  BS: 'Battle-Scarred',
};

export function wearFromFloat(float: number): WearLabel {
  if (float <= 0.07) return 'FN';
  if (float <= 0.15) return 'MW';
  if (float <= 0.38) return 'FT';
  if (float <= 0.45) return 'WW';
  return 'BS';
}

/** Steam prints wear to four decimals on the item; so do we. */
export function formatFloat(float: number): string {
  return float.toFixed(4);
}

/**
 * "3d 4h" / "5h 12m" / "38m" until `iso`; null once the date has passed or
 * can't be parsed. Day granularity above two days, the countdown is a
 * reminder, not a timer.
 */
export function formatUntil(iso: string, now = Date.now()): string | null {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const ms = t - now;
  if (ms <= 0) return null;
  const minutes = Math.ceil(ms / 60000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days >= 2) return `${days}d ${hours}h`;
  if (days === 1) return `1d ${hours}h`;
  if (hours >= 1) return `${hours}h ${mins}m`;
  return `${mins}m`;
}
