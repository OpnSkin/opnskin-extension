/**
 * Steam Community Market.
 *
 * - Listing page (/market/listings/<app>/<name>): one information strip under
 *   the item box with the OpnSkin reference price, the Steam price, weekly
 *   volume and, when we have one, the cheapest OpnSkin listing, with a
 *   Steam-styled buy button when it undercuts Steam.
 * - Search, browse and "my listings" tables: a small OpnSkin price under
 *   Steam's price on every row.
 * - CS2 listing rows: "View in 3D" under the item name, for the skin of that
 *   very listing (its seed, float and stickers).
 *
 * Prices are read from hrefs and the URL. The inspect links come from the
 * page globals, through the main-world bridge.
 */

import { getSettings, onSettingsChange, surfaceOn, CompanionSettings } from '../core/settings';
import { sendCompanion, PriceMap, HistoryPoint, isSupportedApp, headlinePrice, secondaryPrice, SUPPORTED_APPS, PriceEntry, applyDisplayCurrency } from '../core/messages';
import { formatPrice, formatPercent, t } from '../core/format';
import { Panel, Part, mount, debounce, opnskinSearchUrl, opnskinOfferUrl, create3DChip, HOST_ATTR } from './ui';
import { readMarket } from './bridge-client';
import { bindViewer3D } from './viewer-overlay';
import { isViewable3D, viewer3DUrl } from '../core/viewer3d';

let settings: CompanionSettings;
const LISTING_RE = /\/market\/listings\/(\d+)\/([^/?#]+)/;

function parseListingHref(href: string): { appId: number; name: string } | null {
  const m = LISTING_RE.exec(href);
  if (!m) return null;
  try {
    return { appId: Number(m[1]), name: decodeURIComponent(m[2].replace(/\+/g, ' ')) };
  } catch {
    return null;
  }
}

/** Parse "12,34€" / "€12.34" / "12,34 €" into a number, only when it's euros. */
function parseEuro(text: string | null | undefined): number | null {
  if (!text || !text.includes('€')) return null;
  const cleaned = text.replace(/[^\d,.]/g, '');
  if (!cleaned) return null;
  const normalized = cleaned.includes(',') && !cleaned.includes('.') ? cleaned.replace(',', '.') : cleaned.replace(/,/g, '');
  const n = Number(normalized);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function priceParts(entry: PriceEntry | null, name: string, appId: number, steamDomPrice: number | null): Part[] {
  const head = headlinePrice(entry, settings.priceSource);
  const second = secondaryPrice(entry, settings.priceSource);
  const parts: Part[] = [{ kind: 'label', text: 'OpnSkin' }, { kind: 'sep' }];
  if (head === null) {
    parts.push({ kind: 'muted', text: t('cpNoPrice', 'no price yet') });
    return parts;
  }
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
  const cash = entry?.c ?? null;
  if (steamDomPrice !== null && cash !== null) {
    const delta = cash / steamDomPrice - 1;
    parts.push({ kind: 'sep' });
    parts.push({ kind: 'value', text: t('cpVsSteamListing', '$1 vs this listing', [formatPercent(delta)]), tone: delta < -0.05 ? 'good' : undefined });
  }
  if (entry?.v) {
    parts.push({ kind: 'sep' });
    parts.push({ kind: 'muted', text: t('cpSold7d', '$1 sold / 7d', [String(entry.v)]) });
  }
  const game = SUPPORTED_APPS[appId]?.game ?? 'cs2';
  const listingUrl = entry?.i ? opnskinOfferUrl(game, entry.i, 'market') : opnskinSearchUrl(name, game, 'market');
  parts.push({ kind: 'sep' });
  parts.push({
    kind: 'link',
    text: entry?.o ? t('cpOnOpnskinFrom', 'On OpnSkin from $1', [formatPrice(entry.o)]) : t('cpFindOnOpnskin', 'Find on OpnSkin'),
    href: listingUrl,
  });
  // The buy button only appears when OpnSkin actually beats this listing:
  // a button that sends people to a dearer price is a banner, not a service.
  const buy = buyButton(entry, steamDomPrice, listingUrl);
  if (buy) {
    parts.push({ kind: 'break' });
    parts.push(buy);
  }
  return parts;
}

/** Steam-styled "Buy on OpnSkin 12.30 € · −18%" when our cheapest listing undercuts Steam's. */
function buyButton(entry: PriceEntry | null, steamPrice: number | null, href: string, small = false): Part | null {
  const ours = entry?.o ?? null;
  if (ours === null || steamPrice === null || ours >= steamPrice) return null;
  const saving = ours / steamPrice - 1;
  if (saving > -0.02) return null;
  return {
    kind: 'button',
    text: t('cpBuyOnOpnskin', 'Buy on OpnSkin'),
    sub: `${formatPrice(ours)} · ${formatPercent(saving)}`,
    href,
    small,
  };
}

const LISTING_3D_ID = 'opnskin-3d-';

function clearListings3D() {
  document.querySelectorAll(`[id^="${LISTING_3D_ID}"]`).forEach((el) => el.remove());
}

/**
 * "View in 3D" on every CS2 listing Steam shows, later pages included: a
 * button under the item name on the classic page, a "3D" chip on the card's
 * picture in the market beta (its cards are a React tree with hashed class
 * names; the picture is the one node named after its listing).
 */
const decorateListings3D = debounce(async () => {
  if (!surfaceOn(settings, 'market') || !settings.show3d) {
    clearListings3D();
    return;
  }
  const market = await readMarket();
  for (const { listingId, inspectLink, name } of market?.listings ?? []) {
    const id = `${LISTING_3D_ID}${listingId}`;
    if (!isViewable3D(inspectLink) || document.getElementById(id)) continue;
    const href = viewer3DUrl(inspectLink);
    const nameCell = document.querySelector<HTMLElement>(`#listing_${listingId} .market_listing_item_name_block`);
    if (nameCell) {
      const panel = new Panel(id, `
        :host { display: inline-block; }
        .p { font-size: 11px; line-height: 14px; }
      `);
      panel.render([{ kind: 'button', text: t('cpView3D', 'View in 3D'), href, small: true }]);
      bindViewer3D(panel.host, name);
      nameCell.append(panel.host);
      continue;
    }
    const picture = document.querySelector<HTMLElement>(`[style*="/730/${listingId}/"]`)?.parentElement;
    if (!picture) continue;
    const chip = create3DChip(href, t('cpView3D', 'View in 3D'), 'image', name);
    chip.id = id;
    picture.append(chip);
  }
}, 300);

function listings3D() {
  onSettingsChange((next) => {
    settings = next;
    decorateListings3D();
  });
  const obs = new MutationObserver((mutations) => {
    // Our own chips are mutations too; reacting to them would loop.
    const ours = mutations.every((m) => m.removedNodes.length === 0 && Array.from(m.addedNodes).every((n) => (n as HTMLElement).tagName?.startsWith('OPNSKIN-')));
    if (!ours) decorateListings3D();
  });
  obs.observe(document.body, { childList: true, subtree: true });
  decorateListings3D();
}

async function listingPage() {
  const parsed = parseListingHref(location.pathname);
  if (!parsed || !isSupportedApp(parsed.appId)) return;
  const panel = new Panel('opnskin-market-listing', `
    .p { padding: 8px 12px; margin: 8px 0 12px; border-left: 2px solid #3a4756; background: rgba(0,0,0,.18); font-size: 12px; }
  `);
  const mounted = mount(panel.host, [
    { selector: '.market_listing_iteminfo', where: 'append' },
    { selector: '#largeiteminfo', where: 'after' },
    { selector: '.market_listing_largeimage', where: 'after' },
    { selector: '#searchResultsTable', where: 'before' },
    { selector: '.market_listing_table', where: 'before' },
  ]);
  if (!mounted) return;

  let prices: PriceMap = {};
  let history: HistoryPoint[] = [];
  try {
    prices = await sendCompanion<PriceMap>({ type: 'CP_GET_PRICES', appId: parsed.appId, names: [parsed.name] });
  } catch {
    /* render "no price" below */
  }
  const render = () => {
    if (!surfaceOn(settings, 'market')) {
      panel.remove();
      return;
    }
    const steamDom = parseEuro(document.querySelector('.market_listing_price_with_fee')?.textContent);
    const parts = priceParts(prices[parsed.name] ?? null, parsed.name, parsed.appId, steamDom);
    if (settings.showChart && history.length >= 2) {
      parts.push({ kind: 'chart', points: history, format: formatPrice, caption: t('cpChart30d', 'daily low, 30 days') });
    }
    panel.render(parts);
  };
  render();
  sendCompanion<HistoryPoint[]>({ type: 'CP_GET_HISTORY', appId: parsed.appId, name: parsed.name, period: '30d' })
    .then((points) => {
      history = points ?? [];
      render();
    })
    .catch(() => {});
  onSettingsChange(async (next) => {
    settings = next;
    await applyDisplayCurrency();
    render();
  });
  // Steam loads the listings table after the page; the lowest price arrives late.
  const obs = new MutationObserver(debounce(render, 400));
  obs.observe(document.body, { childList: true, subtree: true });
}

const ROW_MARK = 'data-opnskin-row';

const decorateRows = debounce(async () => {
  if (!surfaceOn(settings, 'market')) return;
  const links = Array.from(document.querySelectorAll<HTMLAnchorElement>(`a.market_listing_row_link:not([${ROW_MARK}])`));
  if (links.length === 0) return;

  const byApp = new Map<number, Set<string>>();
  const targets: Array<{ link: HTMLAnchorElement; appId: number; name: string }> = [];
  for (const link of links) {
    link.setAttribute(ROW_MARK, '1');
    const parsed = parseListingHref(link.href);
    if (!parsed || !isSupportedApp(parsed.appId)) continue;
    targets.push({ link, ...parsed });
    if (!byApp.has(parsed.appId)) byApp.set(parsed.appId, new Set());
    byApp.get(parsed.appId)!.add(parsed.name);
  }
  if (targets.length === 0) return;

  const priceMaps = new Map<number, PriceMap>();
  await Promise.all(
    Array.from(byApp.entries()).map(async ([appId, names]) => {
      try {
        priceMaps.set(appId, await sendCompanion<PriceMap>({ type: 'CP_GET_PRICES', appId, names: Array.from(names) }));
      } catch {
        priceMaps.set(appId, {});
      }
    }),
  );

  for (const { link, appId, name } of targets) {
    const entry = priceMaps.get(appId)?.[name] ?? null;
    const price = headlinePrice(entry, settings.priceSource);
    if (price === null) continue;
    const cell =
      link.querySelector<HTMLElement>('.market_listing_their_price') ||
      link.querySelector<HTMLElement>('.market_listing_price_listings_block') ||
      link.querySelector<HTMLElement>('.market_listing_item_name_block');
    if (!cell) continue;
    const panel = new Panel(`opnskin-row-${Math.random().toString(36).slice(2, 8)}`, `
      .p { font-size: 11px; line-height: 14px; padding-top: 2px; white-space: nowrap; }
    `);
    // Rows are a fixed height: the buy button replaces the price line rather
    // than stacking under it.
    const game = SUPPORTED_APPS[appId]?.game ?? 'cs2';
    const steamRow = parseEuro(cell.querySelector('.normal_price')?.textContent ?? cell.textContent);
    const buy = buyButton(entry, steamRow, entry?.i ? opnskinOfferUrl(game, entry.i, 'market') : opnskinSearchUrl(name, game, 'market'), true);
    panel.render(buy ? [buy] : [{ kind: 'label', text: 'OpnSkin' }, { kind: 'muted', text: ' ' }, { kind: 'value', text: formatPrice(price) }]);
    cell.append(panel.host);
  }
}, 200);

function clearRows() {
  document.querySelectorAll(`[${HOST_ATTR}="panel"][id^="opnskin-row-"]`).forEach((el) => el.remove());
  document.querySelectorAll(`[${ROW_MARK}]`).forEach((el) => el.removeAttribute(ROW_MARK));
}

async function main() {
  settings = await getSettings();
  await applyDisplayCurrency();
  // On every market page: the beta moves between pages without reloading.
  listings3D();
  if (LISTING_RE.test(location.pathname)) {
    await listingPage();
    return;
  }
  onSettingsChange(async (next) => {
    settings = next;
    await applyDisplayCurrency();
    if (!surfaceOn(next, 'market')) clearRows();
    else {
      clearRows();
      decorateRows();
    }
  });
  const obs = new MutationObserver(() => decorateRows());
  obs.observe(document.body, { childList: true, subtree: true });
  decorateRows();
}

main().catch((err) => console.warn('[OPNSKIN] market companion failed:', err));
