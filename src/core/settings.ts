/**
 * Companion settings, stored in chrome.storage.sync so they follow the user
 * across browsers. Every Steam surface has its own switch: a user who runs
 * another pricing extension can turn ours off where it collides, without
 * losing the trade assistant.
 */

export type PriceSource = 'cash' | 'steam';
export type BadgePosition = 'auto' | 'bottom-left' | 'top-right';

export interface CompanionSettings {
  /** Master switch for everything the companion draws on Steam pages. */
  enabled: boolean;
  inventory: boolean;
  market: boolean;
  trade: boolean;
  offers: boolean;
  /** Inventory value on other people's Steam profiles and on the other side of a trade. */
  profile: boolean;
  priceSource: PriceSource;
  showSecondary: boolean;
  /** 24h trend arrows on tiles and the 24h change in detail strips. */
  showTrend: boolean;
  /** 30-day sparkline in the item detail strip and on market item pages. */
  showChart: boolean;
  badgePosition: BadgePosition;
  /** Float, wear and paint seed in the item detail strip and on trade pages. */
  showFloat: boolean;
  /** "Tradable in …" countdown on locked inventory tiles. */
  showTradeLock: boolean;
  /** "View in 3D" on CS2 skins: inventory, market listings, trade offers. */
  show3d: boolean;
  /** Display currency (ISO code); prices are stored in EUR and converted on display. */
  currency: string;
  /**
   * Take an OpnSkin listing down as soon as its item leaves in a Steam trade
   * that is not an OpnSkin sale (sold on another marketplace, sent to a
   * friend), so no buyer pays for an item that is gone. See core/auto-delist.ts.
   */
  autoDelist: boolean;
  /**
   * Keep the OpnSkin account's trade link equal to the one on Steam (read
   * from the user's own privacy page). See core/trade-url-sync.ts.
   */
  syncTradeUrl: boolean;
  /** Browser notifications for trade events (needs the optional `notifications` permission). Off by default. */
  notify: boolean;
}

export const DEFAULT_SETTINGS: CompanionSettings = {
  enabled: true,
  inventory: true,
  market: true,
  trade: true,
  offers: true,
  profile: true,
  priceSource: 'cash',
  showSecondary: true,
  showTrend: true,
  showChart: true,
  badgePosition: 'auto',
  showFloat: true,
  showTradeLock: true,
  show3d: true,
  currency: 'EUR',
  autoDelist: true,
  syncTradeUrl: true,
  notify: false,
};

const KEY = 'opnskin_settings';

export async function getSettings(): Promise<CompanionSettings> {
  try {
    const stored = await chrome.storage.sync.get(KEY);
    return { ...DEFAULT_SETTINGS, ...(stored[KEY] as Partial<CompanionSettings> | undefined) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function updateSettings(patch: Partial<CompanionSettings>): Promise<CompanionSettings> {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await chrome.storage.sync.set({ [KEY]: next });
  return next;
}

/** Re-run `cb` whenever settings change (content scripts use it to re-render). */
export function onSettingsChange(cb: (settings: CompanionSettings) => void): void {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' || !changes[KEY]) return;
    cb({ ...DEFAULT_SETTINGS, ...(changes[KEY].newValue as Partial<CompanionSettings> | undefined) });
  });
}

export type Surface = 'inventory' | 'market' | 'trade' | 'offers' | 'profile';

/** A surface draws only when the master switch and its own switch are on. */
export function surfaceOn(settings: CompanionSettings, surface: Surface): boolean {
  return settings.enabled && settings[surface];
}
