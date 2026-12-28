/**
 * Trade offer pages (creating one, viewing one): the value of each side and
 * the balance between them. Layered on top of the trade assistant, which
 * keeps its own scripts untouched; this one only reads.
 *
 * The imbalance warning is deliberately quiet (a line of amber text) and only
 * fires outside the OpnSkin flow, where the escrow already protects the user.
 */

import { readTrade, BridgeItem } from './bridge-client';
import { getSettings, onSettingsChange, surfaceOn, CompanionSettings } from '../core/settings';
import { sendCompanion, PriceMap, AssetInfoMap, TraderMap, InventorySummary, isSupportedApp, headlinePrice, applyDisplayCurrency } from '../core/messages';
import { memberParts, scamWarningParts } from './trader-parts';
import { formatPrice, formatPriceCompact, formatPercent, t } from '../core/format';
import { Panel, Part, mount, debounce, createBadge, createLockBadge, create3DChip } from './ui';
import { wearFromFloat, formatFloat } from '../core/wear';
import { isViewable3D, viewer3DUrl } from '../core/viewer3d';

let settings: CompanionSettings;
const prices = new Map<number, PriceMap>();
// Float/paint seed per asset, by owner. The page rarely carries them for
// items already in the trade, so the background resolves them (Steam JSON
// for either party, then OpnSkin's cache).
const assetInfo = new Map<string, AssetInfoMap>();
const assetInfoAsked = new Set<string>();
let traders: TraderMap = {};
let tradersAskedFor = '';
let theirSummary: InventorySummary | null = null;
let summaryAskedFor = '';
const PANEL_CSS = `.p { padding: 4px 8px 6px; font-size: 12px; }`;
const mePanel = new Panel('opnskin-trade-me', PANEL_CSS);
const themPanel = new Panel('opnskin-trade-them', PANEL_CSS);

function isOpnskinFlow(): boolean {
  return location.search.includes('opnskin_tx') || !!document.getElementById('opnskin-banner');
}

async function ensurePrices(items: BridgeItem[]) {
  const byApp = new Map<number, Set<string>>();
  for (const it of items) {
    if (!it.name || !isSupportedApp(it.appid)) continue;
    const known = prices.get(it.appid);
    if (known && it.name in known) continue;
    if (!byApp.has(it.appid)) byApp.set(it.appid, new Set());
    byApp.get(it.appid)!.add(it.name);
  }
  await Promise.all(
    Array.from(byApp.entries()).map(async ([appId, names]) => {
      try {
        const fetched = await sendCompanion<PriceMap>({ type: 'CP_GET_PRICES', appId, names: Array.from(names) });
        prices.set(appId, { ...(prices.get(appId) ?? {}), ...fetched });
      } catch {
        /* leave unknown */
      }
    }),
  );
}

function ensureAssetInfo(steamId: string | null, items: BridgeItem[]) {
  if (!settings.showFloat || !steamId) return;
  const ids = items.filter((i) => i.appid === 730 && i.float === null).map((i) => i.assetid);
  const known = assetInfo.get(steamId) ?? {};
  const missing = ids.filter((id) => !(id in known));
  if (missing.length === 0) return;
  const key = `${steamId}|${missing.join(',')}`;
  if (assetInfoAsked.has(key)) return;
  assetInfoAsked.add(key);
  sendCompanion<AssetInfoMap>({ type: 'CP_GET_ASSET_INFO', appId: 730, steamId, assetIds: missing })
    .then((fetched) => {
      const map = assetInfo.get(steamId) ?? {};
      for (const id of missing) map[id] = fetched?.[id] ?? { f: null, p: null };
      assetInfo.set(steamId, map);
      sync();
    })
    .catch(() => {});
}

function ensureTrader(steamId: string | null) {
  if (!steamId || tradersAskedFor === steamId) return;
  tradersAskedFor = steamId;
  sendCompanion<TraderMap>({ type: 'CP_GET_TRADERS', steamIds: [steamId] })
    .then((fetched) => {
      traders = { ...traders, ...(fetched ?? {}) };
      sync();
    })
    .catch(() => {});
}

/** The other party's CS2 inventory, valued: one shared Steam read per account. */
function ensureTheirSummary(steamId: string | null) {
  if (!settings.profile || !steamId || summaryAskedFor === steamId) return;
  summaryAskedFor = steamId;
  sendCompanion<InventorySummary>({ type: 'CP_GET_INVENTORY_SUMMARY', steamId, appId: 730 })
    .then((s) => {
      theirSummary = s ?? null;
      sync();
    })
    .catch(() => {});
}

function theirInventoryParts(): Part[] {
  const s = theirSummary;
  if (!settings.profile || !s) return [];
  const parts: Part[] = [{ kind: 'muted', text: `${t('cpInventoryCs2', 'CS2 inventory')} ` }];
  if (s.status === 'private') parts.push({ kind: 'muted', text: t('cpInventoryPrivate', 'inventory is private') });
  else if (s.status !== 'ok') return [];
  else {
    parts.push({ kind: 'value', text: formatPrice(s.value) });
    parts.push({ kind: 'sep' });
    parts.push({ kind: 'muted', text: t('cpItems', '$1 items', [String(s.total || s.count)]) });
  }
  return parts;
}

function floatOf(steamId: string | null, item: BridgeItem): number | null {
  if (item.float !== null) return item.float;
  if (!steamId) return null;
  return assetInfo.get(steamId)?.[item.assetid]?.f ?? null;
}

/**
 * Price (bottom-left), for CS2 "FT 0.2134" (top-left) and "3D" (bottom-right)
 * on each item sitting in a trade slot. Slot tiles are id'd "item730_2_<assetid>".
 */
function badgeSlots(selector: string, steamId: string | null, items: BridgeItem[]) {
  const byAsset = new Map(items.map((i) => [i.assetid, i]));
  document.querySelectorAll<HTMLElement>(`${selector} .item[id]`).forEach((tile) => {
    const m = /^item\d+_\d+_(\d+)$/.exec(tile.id);
    const item = m ? byAsset.get(m[1]) : undefined;
    if (!item) return;
    const price = headlinePrice(prices.get(item.appid)?.[item.name], settings.priceSource);
    const f = floatOf(steamId, item);
    const wantPrice = price !== null ? formatPriceCompact(price) : null;
    const wantFloat = settings.showFloat && f !== null ? `${wearFromFloat(f)} ${formatFloat(f)}` : null;
    const want3d = settings.show3d && isViewable3D(item.inspectLink) ? viewer3DUrl(item.inspectLink) : null;
    const key = `${wantPrice ?? ''}|${wantFloat ?? ''}|${want3d ?? ''}`;
    if (tile.dataset.opnskinKey === key) return;
    tile.dataset.opnskinKey = key;
    tile.querySelectorAll('opnskin-price, opnskin-lock, opnskin-3d').forEach((el) => el.remove());
    if (!wantPrice && !wantFloat && !want3d) return;
    if (getComputedStyle(tile).position === 'static') tile.style.position = 'relative';
    if (wantPrice) tile.append(createBadge(wantPrice, 'bottom-left'));
    if (wantFloat) {
      // The lock badge is the top-left slot; reuse its frame without the icon.
      const b = createLockBadge(wantFloat);
      b.shadowRoot?.querySelector('svg')?.remove();
      tile.append(b);
    }
    if (want3d) tile.append(create3DChip(want3d, t('cpView3D', 'View in 3D'), 'tile', item.name));
  });
}

function valueOf(items: BridgeItem[]): { sum: number; priced: number } {
  let sum = 0;
  let priced = 0;
  for (const it of items) {
    const p = headlinePrice(prices.get(it.appid)?.[it.name], settings.priceSource);
    if (p !== null) {
      sum += p;
      priced++;
    }
  }
  return { sum, priced };
}

function sideParts(label: string, items: BridgeItem[]): Part[] {
  const { sum, priced } = valueOf(items);
  const parts: Part[] = [{ kind: 'label', text: 'OpnSkin' }, { kind: 'sep' }, { kind: 'muted', text: `${label} ` }];
  if (items.length === 0) {
    parts.push({ kind: 'muted', text: t('cpNoItems', 'no items') });
    return parts;
  }
  parts.push({ kind: 'value', text: formatPrice(sum) });
  if (priced < items.length) {
    parts.push({ kind: 'muted', text: ` ${t('cpPricedOf', '($1 of $2 priced)', [String(priced), String(items.length)])}` });
  }
  return parts;
}

function mountPanels() {
  if (!mePanel.host.isConnected) {
    mount(mePanel.host, [
      { selector: '#your_slots', where: 'before' },
      { selector: '#trade_yours .trade_box_header', where: 'after' },
      { selector: '#trade_yours .trade_box_contents', where: 'prepend' },
    ]);
  }
  if (!themPanel.host.isConnected) {
    mount(themPanel.host, [
      { selector: '#their_slots', where: 'before' },
      { selector: '#trade_theirs .trade_box_header', where: 'after' },
      { selector: '#trade_theirs .trade_box_contents', where: 'prepend' },
    ]);
  }
}

const sync = debounce(async () => {
  if (!surfaceOn(settings, 'trade')) return;
  const trade = await readTrade();
  if (!trade) return;
  await ensurePrices([...trade.me, ...trade.them]);

  mountPanels();
  mePanel.render(sideParts(t('cpYouGive', 'you give'), trade.me));

  const themParts = sideParts(t('cpYouGet', 'you get'), trade.them);
  const give = valueOf(trade.me).sum;
  const get = valueOf(trade.them).sum;
  // Running balance while the trade is built: cash and, against what you
  // give, percent. Re-rendered on every slot change through the observer.
  if (trade.me.length > 0 || trade.them.length > 0) {
    const delta = get - give;
    let text = `${delta >= 0 ? '+' : '−'}${formatPrice(Math.abs(delta))}`;
    if (give > 0 && trade.them.length > 0) text += ` (${formatPercent(delta / give)})`;
    themParts.push({ kind: 'sep' });
    themParts.push({ kind: 'muted', text: `${t('cpNet', 'net')} ` });
    themParts.push({ kind: 'chip', text, tone: delta > 0.005 ? 'good' : delta < -0.005 ? 'bad' : undefined });
  }
  ensureAssetInfo(trade.mySteamId, trade.me);
  ensureAssetInfo(trade.theirSteamId, trade.them);
  badgeSlots('#your_slots', trade.mySteamId, trade.me);
  badgeSlots('#their_slots', trade.theirSteamId, trade.them);
  if (!isOpnskinFlow() && trade.me.length > 0) {
    const gap = give - get;
    if (gap > Math.max(5, give * 0.2)) {
      themParts.push({ kind: 'break' });
      themParts.push({ kind: 'value', text: t('cpUnbalanced', 'You give $1 more than you get. No escrow outside OpnSkin.', [formatPrice(gap)]), tone: 'warn' });
    }
  }
  ensureTrader(trade.theirSteamId);
  ensureTheirSummary(trade.theirSteamId);
  const partner = traders[trade.theirSteamId ?? ''];
  const member = memberParts(partner, 'trade');
  const theirInv = theirInventoryParts();
  if (member.length > 0 || theirInv.length > 0) {
    themParts.push({ kind: 'break' });
    if (member.length > 0) themParts.push(...member);
    if (member.length > 0 && theirInv.length > 0) themParts.push({ kind: 'sep' });
    themParts.push(...theirInv);
  }
  if (!isOpnskinFlow()) {
    const warning = scamWarningParts(partner, give, get);
    if (warning.length > 0) {
      themParts.push({ kind: 'break' });
      themParts.push(...warning);
    }
  }
  themPanel.render(themParts);
}, 300);

async function main() {
  settings = await getSettings();
  await applyDisplayCurrency();
  onSettingsChange(async (next) => {
    settings = next;
    await applyDisplayCurrency();
    if (!surfaceOn(next, 'trade')) {
      mePanel.remove();
      themPanel.remove();
    } else sync();
  });
  if (!surfaceOn(settings, 'trade')) return;
  const obs = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if ((m.target as HTMLElement).tagName?.startsWith('OPNSKIN-')) continue;
      if (m.type === 'childList' && m.addedNodes.length > 0 && Array.from(m.addedNodes).every((n) => (n as HTMLElement).tagName?.startsWith('OPNSKIN-'))) continue;
      sync();
      return;
    }
  });
  obs.observe(document.body, { childList: true, subtree: true });
  sync();
}

main().catch((err) => console.warn('[OPNSKIN] trade companion failed:', err));
