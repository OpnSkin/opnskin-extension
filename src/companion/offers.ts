/**
 * Trade offers list: a price on every tile, a value line under each side,
 * and a net chip (what you get minus what you give, cash and percent) in the
 * offer header so a lowball reads at a glance.
 *
 * This page only carries class ids in the DOM (data-economy-item), never
 * names. We resolve them through the class map the extension learns from
 * inventories it has seen (the user's own, plus trade pages). Items we've
 * never seen stay unpriced and the line says so: no guessing.
 */

import { getSettings, onSettingsChange, surfaceOn, CompanionSettings } from '../core/settings';
import { sendCompanion, PriceMap, TraderMap, isSupportedApp, headlinePrice, applyDisplayCurrency, accountIdToSteamId64 } from '../core/messages';
import { memberParts, scamWarningParts } from './trader-parts';
import { formatPrice, formatPriceCompact, formatPercent, t } from '../core/format';
import { Panel, Part, createBadge, debounce, HOST_ATTR } from './ui';

let settings: CompanionSettings;
const MARK = 'data-opnskin-offer';
const ECON_RE = /classinfo\/(\d+)\/(\d+)(?:\/(\d+))?/;

interface Ref {
  appId: number;
  classKey: string;
  el: HTMLElement;
}

function refsOf(block: Element): Ref[] {
  const refs: Ref[] = [];
  block.querySelectorAll<HTMLElement>('.trade_item[data-economy-item]').forEach((el) => {
    const m = ECON_RE.exec(el.getAttribute('data-economy-item') || '');
    if (!m) return;
    const appId = Number(m[1]);
    if (!isSupportedApp(appId)) return;
    refs.push({ appId, classKey: `${m[2]}_${m[3] || '0'}`, el });
  });
  return refs;
}

/**
 * Steam marks the offer creator's items "primary". On the received list the
 * creator is the other party, so primary is what you get; on the sent list
 * it's you, so primary is what you give.
 */
const ON_SENT_PAGE = /\/tradeoffers\/sent/.test(location.pathname);
function isReceiveBlock(block: Element): boolean {
  const primary = block.classList.contains('primary');
  return ON_SENT_PAGE ? !primary : primary;
}

/** The other party's SteamID64, from Steam's miniprofile hook on the offer avatar. */
function partnerSteamId(offer: Element): string | null {
  const el = offer.querySelector<HTMLElement>('[data-miniprofile]');
  return el ? accountIdToSteamId64(el.dataset.miniprofile || '') : null;
}

interface SideValue {
  sum: number;
  priced: number;
  count: number;
}

/** Price badge on one item tile, same look as the inventory tiles. */
function badgeItem(el: HTMLElement, price: number) {
  if (el.querySelector('opnskin-price')) return;
  if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
  el.append(createBadge(formatPriceCompact(price), 'bottom-left'));
}

/** "+12.40 € (+18%)" for what you get minus what you give, relative to what you give. */
function netParts(get: SideValue, give: SideValue): Part[] {
  if (get.priced === 0 && give.priced === 0) return [];
  const net = get.sum - give.sum;
  const partial = get.priced < get.count || give.priced < give.count;
  const tone = net > 0.005 ? 'good' : net < -0.005 ? 'bad' : undefined;
  let text = `${net >= 0 ? '+' : '−'}${formatPrice(Math.abs(net))}`;
  if (give.sum > 0) text += ` (${formatPercent(net / give.sum)})`;
  const parts: Part[] = [{ kind: 'label', text: 'OpnSkin' }, { kind: 'sep' }, { kind: 'muted', text: `${t('cpNet', 'net')} ` }, { kind: 'chip', text, tone }];
  if (partial) parts.push({ kind: 'muted', text: ` ${t('cpPartialPrices', 'some items unpriced')}` });
  return parts;
}

const decorate = debounce(async () => {
  if (!surfaceOn(settings, 'offers')) return;
  const offers = Array.from(document.querySelectorAll<HTMLElement>(`.tradeoffer:not([${MARK}])`));
  if (offers.length === 0) return;
  offers.forEach((o) => o.setAttribute(MARK, '1'));

  const blocks = offers.flatMap((o) => Array.from(o.querySelectorAll<HTMLElement>('.tradeoffer_items')));
  const blockRefs = blocks.map((b) => refsOf(b));

  const keysByApp = new Map<number, Set<string>>();
  for (const refs of blockRefs) for (const r of refs) {
    if (!keysByApp.has(r.appId)) keysByApp.set(r.appId, new Set());
    keysByApp.get(r.appId)!.add(r.classKey);
  }
  if (keysByApp.size === 0) return;

  const nameMaps = new Map<number, Record<string, string>>();
  const priceMaps = new Map<number, PriceMap>();
  await Promise.all(
    Array.from(keysByApp.entries()).map(async ([appId, keys]) => {
      const names = await sendCompanion<Record<string, string>>({ type: 'CP_CLASS_MAP_GET', appId, classKeys: Array.from(keys) }).catch(() => ({}));
      nameMaps.set(appId, names);
      const unique = Array.from(new Set(Object.values(names)));
      if (unique.length === 0) return priceMaps.set(appId, {});
      priceMaps.set(appId, await sendCompanion<PriceMap>({ type: 'CP_GET_PRICES', appId, names: unique }).catch(() => ({})));
    }),
  );

  // Per offer: value each side, badge each tile, then one net chip in the header.
  const sides = new Map<Element, { get: SideValue; give: SideValue }>();
  blocks.forEach((block, i) => {
    const refs = blockRefs[i];
    if (refs.length === 0) return;
    let sum = 0;
    let priced = 0;
    for (const r of refs) {
      const name = nameMaps.get(r.appId)?.[r.classKey];
      const p = name ? headlinePrice(priceMaps.get(r.appId)?.[name], settings.priceSource) : null;
      if (p !== null) {
        sum += p;
        priced++;
        badgeItem(r.el, p);
      }
    }
    const offer = block.closest('.tradeoffer');
    if (offer) {
      const entry = sides.get(offer) ?? { get: { sum: 0, priced: 0, count: 0 }, give: { sum: 0, priced: 0, count: 0 } };
      const side = isReceiveBlock(block) ? entry.get : entry.give;
      side.sum += sum;
      side.priced += priced;
      side.count += refs.length;
      sides.set(offer, entry);
    }
    if (priced === 0) return;
    const panel = new Panel(`opnskin-offer-${Math.random().toString(36).slice(2, 8)}`, `.p { font-size: 11px; padding: 2px 0 4px; }`);
    panel.render([
      { kind: 'label', text: 'OpnSkin' },
      { kind: 'sep' },
      { kind: 'muted', text: `${isReceiveBlock(block) ? t('cpYouGet', 'you get') : t('cpYouGive', 'you give')} ` },
      { kind: 'value', text: priced < refs.length ? `≥ ${formatPrice(sum)}` : formatPrice(sum) },
      ...(priced < refs.length
        ? [{ kind: 'muted' as const, text: ` ${t('cpPricedOf', '($1 of $2 priced)', [String(priced), String(refs.length)])}` }]
        : []),
    ]);
    block.append(panel.host);
  });
  // Who is on the other side: one batched lookup for every new offer.
  const partners = new Map<Element, string>();
  for (const offer of offers) {
    const id = partnerSteamId(offer);
    if (id) partners.set(offer, id);
  }
  let traders: TraderMap = {};
  if (partners.size > 0) {
    traders = await sendCompanion<TraderMap>({ type: 'CP_GET_TRADERS', steamIds: Array.from(new Set(partners.values())) }).catch(() => ({}));
  }

  for (const offer of offers) {
    const value = sides.get(offer) ?? { get: { sum: 0, priced: 0, count: 0 }, give: { sum: 0, priced: 0, count: 0 } };
    const info = traders[partners.get(offer) ?? ''];
    const net = netParts(value.get, value.give);
    const member = memberParts(info, 'offers');
    // The warning only makes sense on offers we received: on the sent list
    // "you give" is our own decision, already taken.
    const warning = ON_SENT_PAGE ? [] : scamWarningParts(info, value.give.sum, value.get.sum);
    if (net.length === 0 && member.length === 0 && warning.length === 0) continue;
    const header = offer.querySelector<HTMLElement>('.tradeoffer_header') ?? offer.querySelector<HTMLElement>('.tradeoffer_items_ctn');
    if (!header) continue;
    const parts: Part[] = [...net];
    if (member.length > 0) {
      if (parts.length > 0) parts.push({ kind: 'sep' });
      parts.push(...member);
    }
    if (warning.length > 0) {
      parts.push({ kind: 'break' });
      parts.push(...warning);
    }
    const panel = new Panel(`opnskin-offer-net-${Math.random().toString(36).slice(2, 8)}`, `
      :host { display: inline-block; margin-left: 12px; vertical-align: middle; }
      .p { font-size: 12px; white-space: nowrap; }
    `);
    panel.render(parts);
    header.append(panel.host);
  }
}, 200);

function clear() {
  document.querySelectorAll(`[${HOST_ATTR}="panel"][id^="opnskin-offer-"]`).forEach((el) => el.remove());
  document.querySelectorAll('.trade_item > opnskin-price').forEach((el) => el.remove());
  document.querySelectorAll(`[${MARK}]`).forEach((el) => el.removeAttribute(MARK));
}

async function main() {
  settings = await getSettings();
  await applyDisplayCurrency();
  onSettingsChange(async (next) => {
    settings = next;
    await applyDisplayCurrency();
    clear();
    if (surfaceOn(next, 'offers')) decorate();
  });
  if (!surfaceOn(settings, 'offers')) return;
  const obs = new MutationObserver(() => decorate());
  obs.observe(document.body, { childList: true, subtree: true });
  decorate();
}

main().catch((err) => console.warn('[OPNSKIN] offers companion failed:', err));
