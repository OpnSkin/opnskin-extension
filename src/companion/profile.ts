/**
 * Someone's Steam profile: what their inventory is worth, game by game, and whether
 * they sell on OpnSkin.
 *
 * One quiet section at the top of Steam's own links (Badges, Inventory, …),
 * in their style: the OpnSkin wordmark, the four games, the
 * value in the chosen one (details on hover), the best item, and for members a seller line with the verified seal and shop. Public inventories only:
 * a private one says so and nothing else is tried. The read itself is the
 * shared one in core/steam-inventory, held ten minutes per account.
 *
 * Runs on /id/<name> and /profiles/<id64> only; every sub-page of a profile
 * (inventory, games, friends…) is left alone.
 */

import { getSettings, onSettingsChange, surfaceOn, CompanionSettings } from '../core/settings';
import { sendCompanion, InventorySummary, TraderInfo, TraderMap, applyDisplayCurrency, SUPPORTED_APPS } from '../core/messages';
import { formatPrice, t } from '../core/format';
import { ACCOUNT_READING_KEY, readOwnTradeBlock } from '../core/trade-status';
import { getShownGame, setShownGame } from '../core/shown-game';
import { HOST_ATTR, mount, opnskinStoreUrl, opnskinSearchUrl } from './ui';

const PROFILE_PATH = /^\/(id|profiles)\/[^/]+\/?$/;
const STEAM_ID64 = /^7656119\d{10}$/;
/** In the order of the panel's tabs. */
const APPS = [730, 570, 252490, 440];

let settings: CompanionSettings;

/**
 * An OpnSkin section in the profile's right column, in Steam's own list style
 * (like "Badges", "Inventory", "Friends"): the wordmark as a section title,
 * then the games, one row for the chosen one's value and one for the best item; a third row for
 * OpnSkin sellers. Present but quiet: no box, no colour beyond the wordmark.
 */
const CSS = `
  :host { all: initial; display: block; margin: 0 0 14px; font-family: "Motiva Sans", Arial, Helvetica, sans-serif; }
  * { box-sizing: border-box; }
  .hd { display: flex; align-items: center; gap: 7px; color: #898989; font-size: 14px; margin: 0 0 4px; }
  .hd img { height: 18px; width: auto; }
  .hd b { color: #ebebeb; font-weight: 600; } .hd b i { font-style: normal; color: #4f7df7; }
  .gm { display: flex; gap: 14px; padding: 2px 0 3px; }
  .gm button { all: unset; cursor: pointer; font-size: 12px; line-height: 20px; color: #898989; border-bottom: 1px solid transparent; }
  .gm button:hover { color: #ebebeb; } .gm button:focus-visible { outline: 1px solid #66c0f4; outline-offset: 2px; }
  .gm button[aria-pressed="true"] { color: #ebebeb; border-color: #4f7df7; }
  .rw { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; padding: 4px 0; font-size: 14px; color: #ebebeb; }
  .rw > span:last-child { color: #898989; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .rw.sm { font-size: 12px; color: #898989; padding-top: 0; }
  .rw .nm { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .why { font-size: 12px; line-height: 1.4; color: #898989; padding: 0 0 6px; }
  a { color: inherit; text-decoration: none; } a:hover { color: #66c0f4; }
  a.shop { color: #66c0f4; font-size: 12px; } a.shop:hover { text-decoration: underline; }
  .seal { display: inline-grid; place-items: center; width: 12px; height: 12px; border-radius: 50%; background: #1E58F0; color: #fff; font-size: 8px; margin-left: 4px; vertical-align: 0; }
`;
const host = document.createElement('opnskin-panel');
host.id = 'opnskin-profile';
host.setAttribute(HOST_ATTR, 'panel');
const root = host.attachShadow({ mode: 'open' });

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

function row(left: Node | string, right: Node | string | null, small = false): HTMLElement {
  const r = el('div', small ? 'rw sm' : 'rw');
  const l = typeof left === 'string' ? el('span', 'nm', left) : left;
  r.append(l);
  if (right !== null) r.append(typeof right === 'string' ? el('span', '', right) : right);
  return r;
}

function renderSection(appId: number, onPick: (appId: number) => void, summary: InventorySummary | null, trader: TraderInfo | undefined, tradeBlock: string | null): void {
  const { game, label } = SUPPORTED_APPS[appId];
  const style = el('style');
  style.textContent = CSS;
  const hd = el('div', 'hd');
  try {
    const img = el('img');
    img.src = chrome.runtime.getURL('icons/mark.png');
    img.alt = '';
    hd.append(img);
  } catch { /* no logo */ }
  const wm = el('b', '', 'Opn');
  wm.append(el('i', '', 'Skin'));
  hd.append(wm);
  const nodes: Node[] = [style, hd];
  if (tradeBlock !== null) {
    nodes.push(row(t('cpTradesSuspended', 'Steam trades suspended'), null));
    if (tradeBlock) {
      const why = el('div', 'why', tradeBlock);
      nodes.push(why);
    }
  }

  const games = el('div', 'gm');
  for (const id of APPS) {
    const b = el('button', '', SUPPORTED_APPS[id].label);
    b.setAttribute('aria-pressed', String(id === appId));
    b.addEventListener('click', () => onPick(id));
    games.append(b);
  }
  nodes.push(games);

  if (!summary) {
    nodes.push(row(t('cpProfileValue', '$1 value', [label]), '…'));
  } else if (summary.status === 'private') {
    nodes.push(row(t('cpProfilePrivate', '$1 inventory is private', [label]), null, true));
  } else if (summary.status === 'throttled') {
    nodes.push(row(t('cpInventoryThrottled', 'Steam is rate limiting, try again in a minute'), null, true));
  } else if (summary.status !== 'ok') {
    nodes.push(row(t('cpInventoryUnavailable', 'inventory unavailable'), null, true));
  } else if (!(summary.total || summary.count)) {
    nodes.push(row(t('cpProfileEmpty', 'No $1 item', [label]), null, true));
  } else {
    const value = row(t('cpProfileValue', '$1 value', [label]), formatPrice(summary.value));
    value.title = t('cpItems', '$1 items', [String(summary.total || summary.count)]) +
      (summary.tradableValue < summary.value ? ` · ${t('cpTradableValue', '$1 tradable', [formatPrice(summary.tradableValue)])}` : '');
    nodes.push(value);
    const best = summary.top[0];
    if (best) {
      const link = el('a', 'nm', `${t('cpProfileTop', 'Top')} : ${best.name}`);
      link.href = opnskinSearchUrl(best.name, game, 'profile');
      link.target = '_blank';
      link.rel = 'noopener';
      link.title = best.name;
      nodes.push(row(link, formatPrice(best.price), true));
    }
  }

  if (trader?.member) {
    const left = el('span', 'nm', t('cpVerifiedSeller', 'OpnSkin seller'));
    if (trader.verified) {
      const seal = el('span', 'seal', '✓');
      seal.title = t('cpIdentityVerified', 'identity verified');
      left.append(seal);
    }
    left.append(` · ${t('cpSalesCount', '$1 sales', [String(trader.sales)])}`);
    let right: HTMLElement | null = null;
    if (trader.store) {
      right = el('a', 'shop', t('cpProfileShop', 'Shop'));
      (right as HTMLAnchorElement).href = opnskinStoreUrl(trader.store, 'profile');
      (right as HTMLAnchorElement).target = '_blank';
      (right as HTMLAnchorElement).rel = 'noopener';
    }
    nodes.push(row(left, right, true));
  }
  root.replaceChildren(...nodes);
}

/** The profile's SteamID64, from the page's own g_rgProfileData. */
function profileSteamId(): string | null {
  for (const script of Array.from(document.scripts)) {
    const text = script.textContent || '';
    const i = text.indexOf('g_rgProfileData');
    if (i < 0) continue;
    const m = /"steamid"\s*:\s*"(\d{17})"/.exec(text.slice(i, i + 4000));
    if (m && STEAM_ID64.test(m[1])) return m[1];
  }
  return null;
}

async function main() {
  if (!PROFILE_PATH.test(location.pathname)) return;
  settings = await getSettings();
  await applyDisplayCurrency();
  if (!surfaceOn(settings, 'profile')) return;
  const steamId = profileSteamId();
  if (!steamId) return;

  const summaries = new Map<number, InventorySummary>();
  let appId = await getShownGame('profile');
  let traders: TraderMap = {};
  let tradeBlock = await readOwnTradeBlock(steamId).catch(() => null);
  const render = () => {
    if (!surfaceOn(settings, 'profile')) {
      host.remove();
      return;
    }
    renderSection(appId, pick, summaries.get(appId) ?? null, traders[steamId], tradeBlock);
    if (!host.isConnected) {
      mount(host, [
        { selector: '.profile_item_links', where: 'prepend' },
        { selector: '.profile_rightcol', where: 'prepend' },
        { selector: '.profile_content', where: 'prepend' },
      ]);
    }
  };
  // One Steam read per game looked at, and only then.
  const read = (id: number) => {
    const failed: InventorySummary = { status: 'error', count: 0, total: 0, priced: 0, value: 0, tradableValue: 0, top: [], at: Date.now() };
    sendCompanion<InventorySummary>({ type: 'CP_GET_INVENTORY_SUMMARY', steamId, appId: id })
      .then((s) => summaries.set(id, s ?? failed), () => summaries.set(id, failed))
      .then(render);
  };
  const pick = (id: number) => {
    appId = id;
    setShownGame('profile', id);
    if (summaries.get(id)?.status !== 'ok') {
      summaries.delete(id);
      read(id);
    }
    render();
  };
  render();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[ACCOUNT_READING_KEY]) return;
    readOwnTradeBlock(steamId).then((b) => {
      tradeBlock = b;
      render();
    }).catch(() => {});
  });

  onSettingsChange(async (next) => {
    settings = next;
    await applyDisplayCurrency();
    render();
  });

  sendCompanion<TraderMap>({ type: 'CP_GET_TRADERS', steamIds: [steamId] })
    .then((fetched) => {
      traders = fetched ?? {};
      render();
    })
    .catch(() => {});
  read(appId);
}

main().catch((err) => console.warn('[OPNSKIN] profile companion failed:', err));
