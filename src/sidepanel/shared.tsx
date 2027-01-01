import type { ComponentChildren } from 'preact';
import type { Market } from '../markets/keys';
import { useEffect, useState } from 'preact/hooks';
import { IconBack } from './icons';
import { formatPrice } from '../core/format';
import { OPNSKIN_BASE_URL } from '../api/opnskin-client';

/** Every site link from the panel carries the attribution pair, see companion/ui.ts. */
export const site = (path: string) => `${OPNSKIN_BASE_URL}${path}${path.includes('?') ? '&' : '?'}src=ext&surface=panel`;

export const GAMES = [
  { appid: '730', key: 'cs2', label: 'CS2' },
  { appid: '570', key: 'dota2', label: 'Dota 2' },
  { appid: '252490', key: 'rust', label: 'Rust' },
  { appid: '440', key: 'tf2', label: 'TF2' },
] as const;
export type GameKey = (typeof GAMES)[number]['key'];

/** The four games, one shown at a time. */
export function GameTabs({ game, onPick }: { game: GameKey; onPick: (g: GameKey) => void }) {
  return (
    <div class="games" role="tablist">
      {GAMES.map((g) => (
        <button role="tab" aria-selected={g.key === game} class={g.key === game ? 'on' : ''} onClick={() => onPick(g.key)}>
          {g.label}
        </button>
      ))}
    </div>
  );
}

/** Same countries as the site's. */
export const SELLER_COUNTRIES = [
  'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU',
  'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK', 'LI', 'NO', 'GB', 'CH', 'US', 'CA',
];

export function countryName(code: string): string {
  try {
    return new Intl.DisplayNames([chrome.i18n.getUILanguage()], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

export function openTab(url: string) {
  chrome.tabs.create({ url }).catch(() => window.open(url, '_blank', 'noopener'));
}

export function Price({ eur, class: cls }: { eur: number; class?: string }) {
  return <span class={`num ${cls ?? ''}`}>{formatPrice(eur)}</span>;
}

/** Rarity code (as stored on listings) to the site's rarity colour. */
const RARITY: Record<string, string> = {
  consumer: '156 163 175',
  industrial: '94 152 217',
  milspec: '30 88 240',
  restricted: '147 51 234',
  classified: '236 72 153',
  covert: '239 68 68',
  exceedingly_rare: '234 179 8',
  contraband: '234 179 8',
};
export function rarityRgb(code?: string | null): string {
  if (!code) return '100 100 110';
  const k = code.toLowerCase().replace(/^rarity_/, '').replace(/_weapon$|_character$/, '').replace(/[\s-]/g, '_');
  if (k.startsWith('common')) return RARITY.consumer;
  if (k.startsWith('uncommon')) return RARITY.industrial;
  if (k.startsWith('rare') && !k.includes('exceedingly')) return RARITY.milspec;
  if (k.startsWith('mythical')) return RARITY.restricted;
  if (k.startsWith('legendary')) return RARITY.classified;
  if (k.startsWith('ancient')) return RARITY.covert;
  return RARITY[k] ?? '100 100 110';
}

export function Thumb({ src, rarity }: { src?: string | null; rarity?: string | null }) {
  return (
    <span class="thumb" style={{ '--rc': rarityRgb(rarity) } as any}>
      {src ? <img src={src} alt="" loading="lazy" /> : null}
    </span>
  );
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return <button class="switch" role="switch" aria-checked={checked} aria-label={label} onClick={() => onChange(!checked)} />;
}

export function Spinner() {
  return <span class="spin" aria-hidden="true" />;
}

/** Cube bar, the site's `.bar-cubes`: a value from 0 to 1 cut into squares. */
export function Cubes({ value, tone = 'blue' }: { value: number; tone?: 'blue' | 'wear' }) {
  const v = Math.max(0, Math.min(1, value));
  return (
    <span class={`cubes ${tone}`}>
      <span style={{ width: `${v * 100}%` }} />
    </span>
  );
}

export function minutesAgo(at: number | string | null | undefined): number | null {
  if (!at) return null;
  const ms = typeof at === 'number' ? at : new Date(at).getTime();
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.round((Date.now() - ms) / 60_000));
}

/** Re-run a loader whenever one of these runtime messages arrives. */
export function useRuntimeEvent(types: string[], cb: (msg: any) => void) {
  useEffect(() => {
    const listener = (msg: any) => {
      if (msg && types.includes(msg.type)) cb(msg);
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [types.join(','), cb]);
}

export function useAsync<T>(fn: () => Promise<T>, deps: any[]): { data: T | null; error: any; loading: boolean; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    fn()
      .then((d) => alive && (setData(d), setError(null)))
      .catch((e) => alive && setError(e))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [...deps, tick]);
  return { data, error, loading, reload: () => setTick((t) => t + 1) };
}

/** Header of a secondary screen: back to the wallet, title, optional actions. */
export function SubHeader({ title, onBack, children }: { title: string; onBack: () => void; children?: ComponentChildren }) {
  return (
    <header class="subhead">
      <button class="icon-btn" onClick={onBack} aria-label="Back"><IconBack size={18} /></button>
      <h2>{title}</h2>
      <span class="grow" />
      {children}
    </header>
  );
}

/**
 * A marketplace's logo, small, next to its name: only where the seller links
 * an account and picks the sites (settings, sell sheet, listings), and where
 * an item sold (trades, the value curve).
 */
export function MarketMark({ m }: { m: 'opnskin' | Market }) {
  return <img class="mkmark" src={chrome.runtime.getURL(`icons/markets/${m}.png`)} alt="" />;
}
