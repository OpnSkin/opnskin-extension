/**
 * Steam inventory page: a price badge on every tile, a total for the loaded
 * inventory, and a price line in the item detail panel.
 *
 * Reads only what Steam has already loaded (via the main-world bridge). Never
 * asks Steam for more pages: that's the user's click, not ours.
 */

import { readInventory, BridgeItem } from './bridge-client';
import { getSettings, onSettingsChange, surfaceOn, CompanionSettings } from '../core/settings';
import { sendCompanion, PriceMap, HistoryPoint, AssetInfoMap, isSupportedApp, headlinePrice, secondaryPrice, SUPPORTED_APPS, applyDisplayCurrency, type InventorySummary } from '../core/messages';
import { formatPrice, formatPriceCompact, formatPercent as formatPercentSigned, t } from '../core/format';
import { createBadge, updateBadge, createLockBadge, updateLockBadge, create3DChip, set3DChipHref, createCountBadge, Panel, Part, mount, debounce, hasThirdPartyOverlay, opnskinSearchUrl, opnskinSellUrl, opnskinOfferUrl, significantDelta, BadgePos, HOST_ATTR } from './ui';
import { wearFromFloat, WEAR_NAMES, formatFloat, formatUntil } from '../core/wear';
import { isViewable3D, viewer3DUrl } from '../core/viewer3d';

let settings: CompanionSettings;
let prices: PriceMap = {};
let itemsByAsset = new Map<string, BridgeItem>();
let currentApp = 0;
let lastClassMapSize = 0;
let lastReportedTotal = -1;
// Sits in the game header, right of the "COUNTER STRIKE 2" logo and above
// "Show advanced filters". The logo is an inline <img> on the baseline of a
// 69px line, so the strip is top-aligned and pushed down to the logo's middle.
const totalPanel = new Panel('opnskin-inventory-total', `
  :host { display: inline-block; vertical-align: top; margin: 26px 0 0 22px; }
  .p { display: inline; font-size: 13px; white-space: nowrap; }
`);
// Item detail strip. Steam's detail box (#iteminfo0/1) is a React root with
// hashed class names, so we never insert inside it: the strip sits above it,
// as the first child of the right column.
const infoPanel = new Panel('opnskin-iteminfo', `
  .p { padding: 8px 12px; margin: 0 0 8px; border-left: 2px solid #3a4756; background: rgba(0, 0, 0, .18); font-size: 12px; }
`);
const TILE_ID_RE = /^(?:item)?(\d+)_(\d+)_(\d+)$/;
const histories = new Map<string, HistoryPoint[] | null>();
let infoRenderedFor = '';
// Float and paint seed per asset. The bridge fills what Steam put on the
// page; the background resolves the rest (Steam JSON, then OpnSkin's cache)
// once per inventory, keyed by owner.
let assetInfo: AssetInfoMap = {};
let assetInfoAskedFor = '';
let lockTimer: ReturnType<typeof setInterval> | null = null;
// An item is worth selling on OpnSkin when our cash reference beats Steam's
// price by a clear margin: 5%, so a rounding difference never earns a button.
const SELL_EDGE = 0.05;

function sellsHigherOnOpnskin(entry: PriceMap[string]): boolean {
  const cash = entry?.c ?? null;
  const steam = entry?.s ?? null;
  return cash !== null && steam !== null && steam > 0 && cash / steam - 1 >= SELL_EDGE;
}

function badgePosFor(holder: Element): BadgePos {
  if (settings.badgePosition === 'bottom-left') return 'bottom-left';
  if (settings.badgePosition === 'top-right') return 'top-right';
  return hasThirdPartyOverlay(holder) ? 'top-right' : 'bottom-left';
}

function clearAll() {
  document.querySelectorAll(`[${HOST_ATTR}="badge"]`).forEach((el) => el.remove());
  totalPanel.remove();
  infoPanel.remove();
}

function renderBadges(appid: number, contextid: string) {
  // Inventory tiles are id'd "730_2_<assetid>"; trade pages use "item730_2_<assetid>".
  const tiles = document.querySelectorAll<HTMLElement>(
    `.itemHolder > .item[id^="${appid}_${contextid}_"], .itemHolder > .item[id^="item${appid}_${contextid}_"]`,
  );
  // Copies of each skin in the loaded inventory: Steam never stacks CS2 items.
  const copies = new Map<string, number>();
  for (const item of itemsByAsset.values()) copies.set(item.name, (copies.get(item.name) ?? 0) + 1);
  tiles.forEach((tile) => {
    const holder = tile.parentElement;
    if (!holder) return;
    const m = TILE_ID_RE.exec(tile.id);
    if (!m) return;
    const assetid = m[3];
    const item = itemsByAsset.get(assetid);
    const entry = item ? prices[item.name] : null;
    const price = headlinePrice(entry, settings.priceSource);
    const existing = holder.querySelector<HTMLElement>(`opnskin-price[data-asset="${assetid}"]`);
    renderLock(holder, item, assetid);
    const count = item ? copies.get(item.name) ?? 1 : 1;
    const pos = badgePosFor(holder);
    // The top-right corner is the count's, unless the price had to move there.
    const countInPrice = count > 1 && pos === 'top-right';
    renderCount(holder, count > 1 && !countInPrice ? count : 0, assetid);

    if (price === null) {
      existing?.remove();
      return;
    }
    const text = `${formatPriceCompact(price)}${countInPrice ? ` ×${count}` : ''}`;
    const delta = settings.showTrend ? significantDelta(entry?.d) : null;
    if (existing) {
      updateBadge(existing, text, pos, delta);
      return;
    }
    if (getComputedStyle(holder).position === 'static') {
      // Steam positions .itemHolder relatively; if a third party reset it, our
      // absolute badge would drift. Restoring the single property is the one
      // exception to "never style Steam nodes".
      holder.style.position = 'relative';
    }
    const badge = createBadge(text, pos, delta);
    badge.dataset.asset = assetid;
    holder.append(badge);
  });
}

/** "×3" on a tile whose skin the inventory holds more than once; 0 removes it. */
function renderCount(holder: HTMLElement, count: number, assetid: string) {
  const existing = holder.querySelector<HTMLElement>(`opnskin-count[data-asset="${assetid}"]`);
  const text = count > 1 ? `×${count}` : null;
  if (existing && existing.dataset.key === text) return;
  existing?.remove();
  if (!text) return;
  if (getComputedStyle(holder).position === 'static') holder.style.position = 'relative';
  const badge = createCountBadge(text);
  badge.dataset.asset = assetid;
  badge.dataset.key = text;
  holder.append(badge);
}

/** "🔒 3d 4h" on a tile whose item is still under Steam's trade hold. */
function renderLock(holder: HTMLElement, item: BridgeItem | undefined, assetid: string) {
  const existing = holder.querySelector<HTMLElement>(`opnskin-lock[data-asset="${assetid}"]`);
  const text = settings.showTradeLock && item?.tradableAfter ? formatUntil(item.tradableAfter) : null;
  if (!text) {
    existing?.remove();
    return;
  }
  if (existing) {
    updateLockBadge(existing, text);
    return;
  }
  if (getComputedStyle(holder).position === 'static') holder.style.position = 'relative';
  const badge = createLockBadge(text);
  badge.dataset.asset = assetid;
  holder.append(badge);
}

/** Keep the countdowns honest while the tab stays open: one pass a minute. */
function tickLocks() {
  document.querySelectorAll<HTMLElement>('opnskin-lock[data-asset]').forEach((badge) => {
    const item = itemsByAsset.get(badge.dataset.asset || '');
    const text = item?.tradableAfter ? formatUntil(item.tradableAfter) : null;
    if (!text) badge.remove();
    else updateLockBadge(badge, text);
  });
}

/**
 * Ask the background for float/paint seed of the loaded CS2 items the page
 * itself didn't annotate. One request per (owner, loaded set); the answer
 * merges into `assetInfo` and re-renders the detail strip.
 */
function ensureAssetInfo(inv: { appid: number; steamId: string | null; items: BridgeItem[] }) {
  if (!settings.showFloat || inv.appid !== 730 || !inv.steamId) return;
  const missing = inv.items.filter((i) => i.float === null && !(i.assetid in assetInfo)).map((i) => i.assetid);
  if (missing.length === 0) return;
  const key = `${inv.steamId}|${missing.length}|${missing[0]}|${missing[missing.length - 1]}`;
  if (key === assetInfoAskedFor) return;
  assetInfoAskedFor = key;
  sendCompanion<AssetInfoMap>({ type: 'CP_GET_ASSET_INFO', appId: inv.appid, steamId: inv.steamId, assetIds: missing })
    .then((fetched) => {
      for (const id of missing) assetInfo[id] = fetched?.[id] ?? { f: null, p: null };
      infoRenderedFor = '';
      renderItemInfo();
    })
    .catch(() => {});
}

function floatOf(item: BridgeItem): { f: number | null; p: number | null } {
  const fromPage = item.float !== null || item.paintSeed !== null ? { f: item.float, p: item.paintSeed } : null;
  return fromPage ?? assetInfo[item.assetid] ?? { f: null, p: null };
}

/**
 * The whole inventory, read once in the background (the same read as the
 * profile strip). Steam only loads the pages it shows: without this, a 303-item
 * inventory read "€493, 75 of 303 items loaded" while it held €1,061.
 */
let fullSummary: { key: string; s: InventorySummary } | null = null;
let summaryAsked = '';
let lastTotalArgs: Parameters<typeof renderTotal> | null = null;

function askFullSummary(steamId: string, appid: number) {
  const key = `${steamId}:${appid}`;
  if (summaryAsked === key) return;
  summaryAsked = key;
  sendCompanion<InventorySummary>({ type: 'CP_GET_INVENTORY_SUMMARY', steamId, appId: appid })
    .then((s) => {
      if (s?.status !== 'ok') return;
      fullSummary = { key, s };
      if (lastTotalArgs) renderTotal(...lastTotalArgs);
    })
    .catch(() => {});
}

function renderTotal(appid: number, fullyLoaded: boolean, total: number, isOwn: boolean, steamId: string | null = null) {
  lastTotalArgs = [appid, fullyLoaded, total, isOwn, steamId];
  let sum = 0;
  let priced = 0;
  // 24h portfolio move, over the items that carry a 24h delta.
  let nowWithDelta = 0;
  let beforeWithDelta = 0;
  for (const item of itemsByAsset.values()) {
    const entry = prices[item.name];
    const p = headlinePrice(entry, settings.priceSource);
    if (p !== null) {
      sum += p;
      priced++;
      if (entry?.d !== null && entry?.d !== undefined && entry.d > -1) {
        nowWithDelta += p;
        beforeWithDelta += p / (1 + entry.d);
      }
    }
  }
  let count = itemsByAsset.size;
  // 24h move: over the loaded items (the background read carries no deltas).
  const change = beforeWithDelta > 0 ? nowWithDelta / beforeWithDelta - 1 : null;
  if (!fullyLoaded && count < total && steamId) {
    askFullSummary(steamId, appid);
    const full = fullSummary?.key === `${steamId}:${appid}` ? fullSummary.s : null;
    if (full && full.count >= count) {
      sum = full.value;
      priced = full.priced;
      count = full.count;
    }
  }
  const loadedNote = fullyLoaded || count >= total
    ? t('cpItemsPriced', '$1 of $2 items priced', [String(priced), String(count)])
    : t('cpItemsLoaded', '$1 of $2 items loaded', [String(count), String(total)]);

  const parts: Part[] = [
    { kind: 'label', text: 'OpnSkin' },
    { kind: 'sep' },
    { kind: 'value', text: formatPrice(sum) },
  ];
  if (settings.showTrend && change !== null && Math.abs(change) >= 0.001) {
    parts.push({ kind: 'muted', text: ' ' });
    parts.push({ kind: 'delta', value: change, caption: ` / ${t('cp24h', '24h')}` });
  }
  parts.push({ kind: 'sep' });
  parts.push({ kind: 'muted', text: loadedNote });
  // How many of the loaded items fetch more on OpnSkin than on Steam.
  let sellable = 0;
  for (const item of itemsByAsset.values()) if (item.marketable && sellsHigherOnOpnskin(prices[item.name])) sellable++;
  if (sellable > 0) {
    parts.push({ kind: 'sep' });
    parts.push({ kind: 'link', text: t('cpWorthMoreOnOpnskin', '$1 worth more on OpnSkin', [String(sellable)]), href: opnskinSellUrl('inventory') });
  }
  totalPanel.render(parts);

  if (!totalPanel.host.isConnected) {
    mount(totalPanel.host, [
      { selector: '#inventory_logos', where: 'append' },
      { selector: `#inventory_link_${appid}`, where: 'append' },
      { selector: '.filter_ctn', where: 'before' },
      { selector: '#tabcontent_inventory', where: 'prepend' },
    ]);
  }

  // The panel's curve is the user's own inventory, whole: someone else's, or a
  // part of it (Steam still loading pages, the full read not back yet), is
  // valued on the page only.
  const whole = fullyLoaded || count >= total;
  if (isOwn && whole && Math.round(sum * 100) !== lastReportedTotal) {
    lastReportedTotal = Math.round(sum * 100);
    sendCompanion({
      type: 'CP_REPORT_INVENTORY_VALUE',
      snapshot: { appId: appid, steamId, count, priced, total: Math.round(sum * 100) / 100, at: Date.now() },
    }).catch(() => {});
  }
}

/** Steam's detail box on screen: #iteminfo0 and #iteminfo1 take turns. */
function visibleDetailBox(): HTMLElement | null {
  for (const box of document.querySelectorAll<HTMLElement>('#iteminfo0, #iteminfo1')) {
    if (box.offsetParent !== null) return box;
  }
  return null;
}

/**
 * The selected item's inspect link: the bridge's, else the href of Steam's
 * own "Inspect in Game..." button in the detail box (read only).
 */
function inspectLinkOf(item: BridgeItem, box: HTMLElement | null): string | null {
  if (item.inspectLink) return item.inspectLink;
  return box?.querySelector<HTMLAnchorElement>('a[href*="csgo_econ_action_preview"]')?.getAttribute('href') ?? null;
}

/**
 * The 3D icon on the item's picture in Steam's detail box, where the site
 * puts it. The box is a React tree with hashed class names: the picture is
 * found as its largest image, and the icon is appended next to it, the one
 * node of ours inside Steam's box.
 */
function renderPicture3D(item: BridgeItem) {
  const box = visibleDetailBox();
  const link = settings.show3d && currentApp === 730 ? inspectLinkOf(item, box) : null;
  const href = isViewable3D(link) ? viewer3DUrl(link) : null;
  let picture: HTMLElement | null = null;
  let best = 0;
  box?.querySelectorAll<HTMLImageElement>('img').forEach((img) => {
    const area = img.width * img.height;
    if (area > best) {
      best = area;
      picture = img.parentElement;
    }
  });
  document.querySelectorAll<HTMLElement>('opnskin-3d[data-size="image"]').forEach((chip) => {
    if (!href || chip.parentElement !== picture) chip.remove();
  });
  if (!href || !picture || best < 64 * 64) return;
  const frame = picture as HTMLElement;
  const current = frame.querySelector<HTMLElement>(':scope > opnskin-3d');
  if (current) {
    set3DChipHref(current, href);
    return;
  }
  if (getComputedStyle(frame).position === 'static') frame.style.position = 'relative';
  frame.append(create3DChip(href, t('cpView3D', 'View in 3D'), 'image', item.name));
}

/** Item detail strip, above Steam's detail box, for the selected tile. */
function renderItemInfo() {
  const active = document.querySelector<HTMLElement>('.itemHolder > .item.activeInfo');
  if (!active) return;
  const match = TILE_ID_RE.exec(active.id);
  if (!match) return;
  const item = itemsByAsset.get(match[3]);
  if (!item) return;
  const entry = prices[item.name];
  const head = headlinePrice(entry, settings.priceSource);
  const second = secondaryPrice(entry, settings.priceSource);
  const game = SUPPORTED_APPS[currentApp]?.game ?? 'cs2';

  if (settings.showChart && !histories.has(item.name)) {
    histories.set(item.name, null);
    sendCompanion<HistoryPoint[]>({ type: 'CP_GET_HISTORY', appId: currentApp, name: item.name, period: '30d' })
      .then((points) => {
        histories.set(item.name, points ?? []);
        infoRenderedFor = '';
        renderItemInfo();
      })
      .catch(() => histories.set(item.name, []));
  }
  renderPicture3D(item);
  const info = floatOf(item);
  const renderKey = `${item.assetid}|${histories.get(item.name)?.length ?? -1}|${settings.currency}|${settings.showChart}|${info.f ?? ''}|${info.p ?? ''}|${settings.showFloat}|${settings.showTradeLock}`;
  if (renderKey === infoRenderedFor && infoPanel.host.isConnected) return;
  infoRenderedFor = renderKey;

  if (!infoPanel.host.isConnected) {
    mount(infoPanel.host, [
      { selector: '.inventory_page_right', where: 'prepend' },
      { selector: '#iteminfo0', where: 'before' },
    ]);
  }

  {
    const parts: Part[] = [{ kind: 'label', text: 'OpnSkin' }, { kind: 'sep' }];
    if (head === null) {
      parts.push({ kind: 'muted', text: t('cpNoPrice', 'no price yet') });
    } else {
      parts.push({ kind: 'value', text: formatPrice(head) });
      parts.push({ kind: 'muted', text: ` ${settings.priceSource === 'steam' ? t('cpSteam', 'Steam') : t('cpCash', 'cash')}` });
      if (settings.showTrend && entry?.d !== null && entry?.d !== undefined && Math.abs(entry.d) >= 0.001) {
        parts.push({ kind: 'muted', text: ' ' });
        parts.push({ kind: 'delta', value: entry.d, caption: ` / ${t('cp24h', '24h')}` });
      }
      if (settings.showSecondary && second !== null) {
        parts.push({ kind: 'sep' });
        parts.push({ kind: 'value', text: formatPrice(second) });
        parts.push({ kind: 'muted', text: ` ${settings.priceSource === 'steam' ? t('cpCash', 'cash') : t('cpSteam', 'Steam')}` });
      }
      if (entry?.v) {
        parts.push({ kind: 'sep' });
        parts.push({ kind: 'muted', text: t('cpSold7d', '$1 sold / 7d', [String(entry.v)]) });
      }
      parts.push({ kind: 'break' });
      if (entry?.o) {
        parts.push({ kind: 'link', text: t('cpOnOpnskinFrom', 'On OpnSkin from $1', [formatPrice(entry.o)]), href: entry.i ? opnskinOfferUrl(game, entry.i, 'inventory') : opnskinSearchUrl(item.name, game, 'inventory') });
        parts.push({ kind: 'sep' });
      }
      parts.push({ kind: 'link', text: t('cpSellOnOpnskin', 'Sell on OpnSkin'), href: opnskinSellUrl('inventory') });
      // The button version, only when it would actually pay more than Steam.
      if (item.marketable && sellsHigherOnOpnskin(entry) && entry?.c && entry?.s) {
        parts.push({ kind: 'break' });
        parts.push({
          kind: 'button',
          text: t('cpSellOnOpnskin', 'Sell on OpnSkin'),
          sub: `${formatPrice(entry.c)} · ${t('cpVsSteam', '$1 vs Steam', [formatPercentSigned(entry.c / entry.s - 1)])}`,
          href: opnskinSellUrl('inventory'),
        });
      }
    }
    // CS2 condition line: wear strip, float, exterior, paint seed. Only when
    // we actually know the float; a missing one says nothing.
    if (settings.showFloat && currentApp === 730 && info.f !== null) {
      const wear = wearFromFloat(info.f);
      parts.push({ kind: 'break' });
      parts.push({ kind: 'muted', text: `${t('cpFloat', 'Float')} ` });
      parts.push({ kind: 'value', text: formatFloat(info.f) });
      parts.push({ kind: 'wear', float: info.f });
      parts.push({ kind: 'muted', text: `${wear} · ${WEAR_NAMES[wear]}` });
      if (info.p !== null) {
        parts.push({ kind: 'sep' });
        parts.push({ kind: 'muted', text: `${t('cpPaintSeed', 'Paint seed')} ` });
        parts.push({ kind: 'value', text: String(info.p) });
      }
    }
    if (settings.showTradeLock && item.tradableAfter) {
      const until = formatUntil(item.tradableAfter);
      if (until) {
        const when = new Date(item.tradableAfter);
        parts.push({ kind: 'break' });
        parts.push({ kind: 'value', text: t('cpTradableIn', 'Tradable in $1', [until]), tone: 'warn' });
        parts.push({ kind: 'muted', text: ` (${when.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })})` });
      }
    }
    const points = settings.showChart ? histories.get(item.name) : null;
    if (points && points.length >= 2) {
      parts.push({ kind: 'chart', points, format: formatPrice, caption: t('cpChart30d', 'daily low, 30 days') });
    }
    infoPanel.render(parts);
  }
}

const sync = debounce(async () => {
  if (!surfaceOn(settings, 'inventory')) return;
  const inv = await readInventory();
  if (!inv || !inv.appid) return;
  if (!isSupportedApp(inv.appid)) {
    if (currentApp) clearAll();
    currentApp = 0;
    return;
  }
  if (inv.appid !== currentApp) {
    clearAll();
    currentApp = inv.appid;
    prices = {};
    assetInfo = {};
    assetInfoAskedFor = '';
    lastReportedTotal = -1;
  }

  itemsByAsset = new Map(inv.items.filter((i) => i.name).map((i) => [i.assetid, i]));

  const names = Array.from(new Set(inv.items.map((i) => i.name).filter(Boolean)));
  const unknown = names.filter((n) => !(n in prices));
  if (unknown.length > 0) {
    try {
      const fetched = await sendCompanion<PriceMap>({ type: 'CP_GET_PRICES', appId: inv.appid, names: unknown });
      prices = { ...prices, ...fetched };
    } catch (err) {
      console.warn('[OPNSKIN] inventory prices unavailable:', err);
    }
  }

  if (inv.items.length !== lastClassMapSize) {
    lastClassMapSize = inv.items.length;
    const entries: Record<string, string> = {};
    for (const i of inv.items) if (i.name && i.classid) entries[`${i.classid}_${i.instanceid || '0'}`] = i.name;
    sendCompanion({ type: 'CP_CLASS_MAP_ADD', appId: inv.appid, entries }).catch(() => {});
  }

  renderBadges(inv.appid, inv.contextid);
  renderTotal(inv.appid, inv.fullyLoaded, inv.total, inv.isOwn, inv.steamId);
  ensureAssetInfo(inv);
  renderItemInfo();
  if (!lockTimer) lockTimer = setInterval(tickLocks, 60_000);
}, 250);

async function main() {
  settings = await getSettings();
  await applyDisplayCurrency();
  onSettingsChange(async (next) => {
    settings = next;
    await applyDisplayCurrency();
    if (!surfaceOn(next, 'inventory')) clearAll();
    else sync();
  });
  if (!surfaceOn(settings, 'inventory')) return;

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if ((m.target as HTMLElement).tagName?.startsWith('OPNSKIN-')) continue;
      // Our own badge/panel inserts are mutations too; don't resync on them.
      if (m.type === 'childList' && m.addedNodes.length > 0 && Array.from(m.addedNodes).every((n) => (n as HTMLElement).tagName?.startsWith('OPNSKIN-'))) continue;
      sync();
      return;
    }
  });
  observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ['class'], attributes: true });
  sync();
}

main().catch((err) => console.warn('[OPNSKIN] inventory companion failed:', err));
