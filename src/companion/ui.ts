/**
 * In-page UI primitives for the Steam surfaces.
 *
 * Everything renders inside a Shadow DOM host so Steam's stylesheet and other
 * extensions' rules never leak in or out. The look borrows Steam's own
 * vocabulary (Motiva Sans, the grey/blue-grey text scale, 2px radii) so a
 * badge reads as part of the page rather than a sticker on it. The only
 * colour we own is a muted OpnSkin blue for the wordmark and links.
 */

import { SITE_URL } from '../config';
import { WEAR_SEGMENTS } from '../core/wear';
import { bindViewer3D } from './viewer-overlay';

export const HOST_ATTR = 'data-opnskin';

const FONT = '"Motiva Sans", Arial, Helvetica, sans-serif';

// Extension icon, exposed through web_accessible_resources for steamcommunity.com.
const LOGO_URL = (() => {
  try {
    return chrome.runtime.getURL('icons/mark.png');
  } catch {
    return '';
  }
})();

const BASE_CSS = `
  :host { all: initial; display: block; font-family: ${FONT}; font-size: 12px; line-height: 1.4; color: #8f98a0; }
  * { box-sizing: border-box; }
  .v { color: #c6d4df; font-variant-numeric: tabular-nums; }
  .m { color: #8f98a0; }
  .w { font-weight: 600; letter-spacing: .2px; display: inline-flex; align-items: center; gap: 6px; vertical-align: -2px; }
  .w img { height: 17px; width: auto; display: inline-block; }
  .w .wm { display: inline; white-space: nowrap; }
  .w .w1 { color: #ffffff; }
  .w .w2 { color: #2f6bff; }
  .chart { display: block; margin-top: 6px; }
  .chart svg { display: block; overflow: visible; }
  .chart .axis { font-size: 9px; fill: #8f98a0; font-family: ${FONT}; }
  .warn { color: #d9a441; }
  .good { color: #7cb342; }
  .bad { color: #f87171; }
  .delta { display: inline-flex; align-items: center; gap: 3px; font-variant-numeric: tabular-nums; font-weight: 500; }
  .delta.up { color: #647cc4; }
  .delta.down { color: #f87171; }
  .delta svg { width: 12px; height: 12px; display: inline-block; }
  a { color: #66c0f4; text-decoration: none; }
  a:hover { color: #ffffff; text-decoration: underline; }
  .sep { color: #4c5866; margin: 0 6px; }
  /* OpnSkin blue (#1E58F0, the site's --opnskin-primary) in Steam's button shape, so it reads as ours next to Steam's green. */
  .btn { display: inline-block; margin: 6px 0 0; padding: 0 12px; line-height: 26px; font-size: 13px; font-weight: 400;
         color: #ffffff; text-decoration: none; border-radius: 2px; white-space: nowrap;
         background: linear-gradient(to bottom, #2f6bff 5%, #1e58f0 95%); }
  .btn:hover { color: #ffffff; text-decoration: none; background: linear-gradient(to bottom, #4a7fff 5%, #2f6bff 95%); }
  .btn .sub { color: #c9d8ff; margin-left: 6px; font-size: 12px; }
  .btn.sm { margin: 2px 0 0; padding: 0 7px; line-height: 18px; font-size: 11px; }
  .btn.sm .sub { font-size: 10px; margin-left: 4px; }
  /* Net value chip on trade offers. */
  .chip { display: inline-block; padding: 0 6px; line-height: 18px; border-radius: 2px; font-size: 12px; font-weight: 500;
          font-variant-numeric: tabular-nums; background: rgba(0, 0, 0, .3); color: #c6d4df; }
  .chip.good { color: #9ed46a; background: rgba(124, 179, 66, .16); }
  .chip.bad { color: #f89a9a; background: rgba(248, 113, 113, .16); }
  /* Verified seal: the scalloped blue badge people know from Instagram and X, in OpnSkin blue. */
  .seal { display: inline-block; width: 14px; height: 14px; vertical-align: -3px; margin-left: 4px; }
  /* CS2 wear strip: the site's FloatBar, at strip size. */
  .wear { display: inline-block; vertical-align: middle; width: 120px; height: 4px; position: relative; border-radius: 2px; overflow: visible; margin: 0 6px 0 2px; }
  .wear .seg { position: absolute; top: 0; height: 100%; }
  .wear .mark { position: absolute; top: -3px; width: 2px; height: 10px; margin-left: -1px; background: #ffffff; border-radius: 1px; box-shadow: 0 0 0 1px rgba(0, 0, 0, .6); }
`;

const BADGE_CSS = `
  :host { all: initial; position: absolute; z-index: 5; pointer-events: none; font-family: ${FONT}; }
  :host([data-pos="bottom-left"]) { left: 2px; bottom: 2px; }
  :host([data-pos="top-right"]) { right: 2px; top: 2px; }
  :host([data-pos="top-left"]) { left: 2px; top: 2px; }
  .b.lock { display: inline-flex; align-items: center; gap: 3px; color: #c6d4df; }
  .b.lock svg { width: 9px; height: 9px; display: inline-block; fill: currentColor; opacity: .85; }
  .b { display: inline-block; font-size: 10px; line-height: 13px; font-weight: 500; letter-spacing: .1px;
       color: #d3dbe3; background: rgba(0, 0, 0, .68); padding: 0 3px; border-radius: 2px; white-space: nowrap;
       font-variant-numeric: tabular-nums; }
  .b .delta { display: inline-flex; align-items: center; gap: 2px; margin-left: 4px; font-weight: 500; }
  .b .delta.up { color: #8fa3e6; }
  .b .delta.down { color: #f87171; }
  .b .delta svg { width: 10px; height: 10px; display: inline-block; }
`;

export type BadgePos = 'bottom-left' | 'top-right' | 'top-left';

/** Below a 1% move the 24h delta stays silent; above it, icon + percentage. */
export function significantDelta(delta: number | null | undefined): number | null {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) return null;
  return Math.abs(delta) >= 0.01 ? delta : null;
}

// Phosphor "TrendUp" / "TrendDown", the icons the site uses.
const TREND_UP = 'M232,56V120a8,8,0,0,1-16,0V75.31l-82.34,82.35a8,8,0,0,1-11.32,0L88,123.31,29.66,181.66a8,8,0,0,1-11.32-11.32l64-64a8,8,0,0,1,11.32,0L128,140.69,204.69,64H160a8,8,0,0,1,0-16h64A8,8,0,0,1,232,56Z';
const TREND_DOWN = 'M232,136v64a8,8,0,0,1-8,8H160a8,8,0,0,1,0-16h44.69L128,115.31,93.66,149.66a8,8,0,0,1-11.32,0l-64-64A8,8,0,0,1,29.66,74.34L88,132.69l34.34-34.35a8,8,0,0,1,11.32,0L216,180.69V136a8,8,0,0,1,16,0Z';

function pct(delta: number): string {
  const v = delta * 100;
  const text = Math.abs(v) >= 10 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, '');
  return `${v > 0 ? '+' : ''}${text}%`;
}

/** "⤴ +7%" in the site's blue, "⤵ −7%" in its red. */
export function deltaChip(delta: number): HTMLElement {
  const up = delta > 0;
  const chip = document.createElement('span');
  chip.className = `delta ${up ? 'up' : 'down'}`;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 256 256');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', up ? TREND_UP : TREND_DOWN);
  path.setAttribute('fill', 'currentColor');
  svg.append(path);
  chip.append(svg, document.createTextNode(pct(delta)));
  return chip;
}

function fillBadge(span: HTMLElement, text: string, delta: number | null) {
  span.replaceChildren(document.createTextNode(text));
  if (delta !== null) span.append(deltaChip(delta));
}

export function createBadge(text: string, pos: BadgePos, delta: number | null = null): HTMLElement {
  const host = document.createElement('opnskin-price');
  host.setAttribute(HOST_ATTR, 'badge');
  host.dataset.pos = pos;
  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = BADGE_CSS;
  const span = document.createElement('span');
  span.className = 'b';
  fillBadge(span, text, delta);
  root.append(style, span);
  return host;
}

const VIEW3D_CSS = `
  :host { all: initial; position: absolute; z-index: 6; right: 2px; bottom: 2px; font-family: ${FONT}; }
  :host([data-size="image"]) { right: 8px; bottom: 8px; }
  a { display: flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: 4px;
      color: #ffffff; background: rgba(23, 26, 33, .78); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .14); }
  :host([data-size="image"]) a { width: 32px; height: 32px; border-radius: 6px; }
  a:hover { background: #1e58f0; box-shadow: none; }
  svg { width: 14px; height: 14px; display: block; }
  :host([data-size="image"]) svg { width: 20px; height: 20px; }
`;

// The site's "View in 3D" icon (components/icons Cube3dSphere).
const CUBE_PATH = 'm6 17.6l-2-1.1V14m0-4V7.5l2-1.1m4-2.3L12 3l2 1.1m4 2.3l2 1.1V10m0 4v2.5l-2 1.12m-4 2.28L12 21l-2-1.1m2-7.9l2-1.1m4-2.3l2-1.1M12 12v2.5m0 4V21m0-9l-2-1.12M6 8.6L4 7.5';

/**
 * The 3D icon, bottom-right of a tile or of an item picture, opening the 3D
 * viewer over the page (a new tab on a middle or Ctrl click). Unlike the price badge it is clickable, so it keeps
 * its clicks to itself: Steam moves an item out of a trade on a click or a
 * drag of its tile, and opens the listing on a click of a Market card.
 */
export function create3DChip(href: string, title: string, size: 'tile' | 'image' = 'tile', itemName?: string | null): HTMLElement {
  const host = document.createElement('opnskin-3d');
  host.setAttribute(HOST_ATTR, 'badge');
  host.dataset.size = size;
  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = VIEW3D_CSS;
  const a = document.createElement('a');
  a.target = '_blank';
  a.rel = 'noopener';
  a.title = title;
  a.setAttribute('aria-label', title);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', CUBE_PATH);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  a.append(svg);
  root.append(style, a);
  set3DChipHref(host, href);
  for (const type of ['mousedown', 'mouseup', 'click', 'dblclick', 'touchstart', 'dragstart']) {
    host.addEventListener(type, (e) => e.stopPropagation());
  }
  bindViewer3D(host, itemName);
  return host;
}

export function set3DChipHref(host: HTMLElement, href: string): void {
  const a = host.shadowRoot?.querySelector('a');
  if (a && a.href !== href) a.href = href;
}

/** "×3" at the top-right of a tile: how many copies of this skin the inventory holds. */
export function createCountBadge(text: string): HTMLElement {
  const host = document.createElement('opnskin-count');
  host.setAttribute(HOST_ATTR, 'badge');
  host.dataset.pos = 'top-right';
  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = BADGE_CSS;
  const span = document.createElement('span');
  span.className = 'b';
  span.textContent = text;
  root.append(style, span);
  return host;
}

export function updateBadge(host: HTMLElement, text: string, pos: BadgePos, delta: number | null = null): void {
  host.dataset.pos = pos;
  const span = host.shadowRoot?.querySelector<HTMLElement>('.b');
  if (!span) return;
  const key = `${text}|${delta ?? ''}`;
  if (host.dataset.key === key) return;
  host.dataset.key = key;
  fillBadge(span, text, delta);
}

export type Part =
  | { kind: 'label'; text: string }
  | { kind: 'value'; text: string; tone?: 'warn' | 'good' | 'bad' }
  | { kind: 'muted'; text: string }
  | { kind: 'link'; text: string; href: string }
  | { kind: 'sep' }
  | { kind: 'break' }
  | { kind: 'delta'; value: number; caption?: string }
  | { kind: 'chart'; points: Array<{ p: number; d: string }>; format: (eur: number) => string; caption?: string }
  | { kind: 'button'; text: string; href: string; sub?: string; small?: boolean }
  | { kind: 'chip'; text: string; tone?: 'good' | 'bad' }
  | { kind: 'wear'; float: number }
  | { kind: 'verified'; label: string };

/**
 * A one-line (or few-line) information strip. `render` rebuilds the content
 * from parts, so callers never touch innerHTML with page-provided strings.
 */
export class Panel {
  readonly host: HTMLElement;
  private readonly body: HTMLElement;

  constructor(id: string, extraCss = '') {
    this.host = document.createElement('opnskin-panel');
    this.host.id = id;
    this.host.setAttribute(HOST_ATTR, 'panel');
    const root = this.host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = BASE_CSS + extraCss;
    this.body = document.createElement('div');
    this.body.className = 'p';
    root.append(style, this.body);
  }

  render(parts: Part[]): void {
    const frag = document.createDocumentFragment();
    for (const part of parts) {
      switch (part.kind) {
        case 'label': {
          const el = document.createElement('span');
          el.className = 'w';
          if (part.text === 'OpnSkin') {
            // The wordmark: logo, then "Opn" white, "Skin" OpnSkin blue.
            if (LOGO_URL) {
              const img = document.createElement('img');
              img.src = LOGO_URL;
              img.alt = '';
              el.append(img);
            }
            // "Opn" and "Skin" are one word: a single span, no gap between them.
            const word = document.createElement('span');
            word.className = 'wm';
            const a = document.createElement('span');
            a.className = 'w1';
            a.textContent = 'Opn';
            const b = document.createElement('span');
            b.className = 'w2';
            b.textContent = 'Skin';
            word.append(a, b);
            el.append(word);
          } else {
            el.textContent = part.text;
          }
          frag.append(el);
          break;
        }
        case 'delta': {
          frag.append(deltaChip(part.value));
          if (part.caption) {
            const cap = document.createElement('span');
            cap.className = 'm';
            cap.textContent = part.caption;
            frag.append(cap);
          }
          break;
        }
        case 'chart': {
          const el = sparkline(part.points, part.format, part.caption);
          if (el) frag.append(el);
          break;
        }
        case 'value': {
          const el = document.createElement('span');
          el.className = part.tone ? `v ${part.tone}` : 'v';
          el.textContent = part.text;
          frag.append(el);
          break;
        }
        case 'muted': {
          const el = document.createElement('span');
          el.className = 'm';
          el.textContent = part.text;
          frag.append(el);
          break;
        }
        case 'link': {
          const el = document.createElement('a');
          el.href = part.href;
          el.target = '_blank';
          el.rel = 'noopener';
          el.textContent = part.text;
          frag.append(el);
          break;
        }
        case 'button': {
          const el = document.createElement('a');
          el.className = part.small ? 'btn sm' : 'btn';
          el.href = part.href;
          el.target = '_blank';
          el.rel = 'noopener';
          el.textContent = part.text;
          if (part.sub) {
            const sub = document.createElement('span');
            sub.className = 'sub';
            sub.textContent = part.sub;
            el.append(sub);
          }
          frag.append(el);
          break;
        }
        case 'chip': {
          const el = document.createElement('span');
          el.className = part.tone ? `chip ${part.tone}` : 'chip';
          el.textContent = part.text;
          frag.append(el);
          break;
        }
        case 'wear': {
          frag.append(wearBar(part.float));
          break;
        }
        case 'verified': {
          frag.append(verifiedSeal(part.label));
          break;
        }
        case 'sep': {
          const el = document.createElement('span');
          el.className = 'sep';
          el.textContent = '·';
          frag.append(el);
          break;
        }
        case 'break':
          frag.append(document.createElement('br'));
          break;
      }
    }
    this.body.replaceChildren(frag);
  }

  remove(): void {
    this.host.remove();
  }
}

/** Insert `el` relative to the first matching anchor. Returns false if none matched. */
export function mount(
  el: HTMLElement,
  anchors: Array<{ selector: string; where: 'before' | 'after' | 'prepend' | 'append' }>,
): boolean {
  for (const { selector, where } of anchors) {
    const target = document.querySelector(selector) as HTMLElement | null;
    if (!target) continue;
    if (where === 'before') target.before(el);
    else if (where === 'after') target.after(el);
    else if (where === 'prepend') target.prepend(el);
    else target.append(el);
    return true;
  }
  return false;
}

export function debounce<T extends (...args: any[]) => void>(fn: T, ms: number): T {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return ((...args: any[]) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, ms);
  }) as T;
}

/** Cheap "is another extension already decorating this tile?" check. */
export function hasThirdPartyOverlay(holder: Element, ownTag = 'OPNSKIN-PRICE'): boolean {
  for (const child of Array.from(holder.children)) {
    // Ours (price, lock, count) are not a third party.
    if (child.tagName === ownTag || child.tagName.startsWith('OPNSKIN-')) continue;
    if (child.classList.contains('item')) continue;
    return true;
  }
  return false;
}


/** Which Steam page a link was drawn on; the site credits later purchases and listings to it. */
export type Surface = 'inventory' | 'market' | 'offers' | 'trade' | 'profile' | 'popup';

/** Append the attribution pair to a site URL. */
export function tagged(url: string, surface: Surface): string {
  const u = new URL(url);
  u.searchParams.set('src', 'ext');
  u.searchParams.set('surface', surface);
  return u.toString();
}

export function opnskinSearchUrl(name: string, game: string, surface: Surface): string {
  return tagged(`${SITE_URL}/marketplace?game=${encodeURIComponent(game)}&search=${encodeURIComponent(name)}`, surface);
}

export function opnskinSellUrl(surface: Surface): string {
  return tagged(`${SITE_URL}/sell`, surface);
}

// Phosphor "Lock", the site's icon for a trade hold.
const LOCK_PATH = 'M208,80H176V56a48,48,0,0,0-96,0V80H48A16,16,0,0,0,32,96V208a16,16,0,0,0,16,16H208a16,16,0,0,0,16-16V96A16,16,0,0,0,208,80ZM96,56a32,32,0,0,1,64,0V80H96ZM208,208H48V96H208V208Z';

/** "🔒 3d 4h" at the top-left of a locked tile; pointer-events stay off like the price badge. */
export function createLockBadge(text: string): HTMLElement {
  const host = document.createElement('opnskin-lock');
  host.setAttribute(HOST_ATTR, 'badge');
  host.dataset.pos = 'top-left';
  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = BADGE_CSS;
  const span = document.createElement('span');
  span.className = 'b lock';
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 256 256');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', LOCK_PATH);
  svg.append(path);
  span.append(svg, document.createTextNode(text));
  root.append(style, span);
  return host;
}

export function updateLockBadge(host: HTMLElement, text: string): void {
  const span = host.shadowRoot?.querySelector<HTMLElement>('.b');
  if (!span || host.dataset.key === text) return;
  host.dataset.key = text;
  const svg = span.querySelector('svg');
  span.replaceChildren(...(svg ? [svg] : []), document.createTextNode(text));
}

// A 12-point scalloped seal with a check, the shape every social network uses
// for "verified". Drawn once as a path so it stays crisp at 14px.
const SEAL_PATH = 'M12 1.5l2.2 1.6 2.7-.4 1 2.6 2.5 1.1-.4 2.7 1.6 2.2-1.6 2.2.4 2.7-2.5 1.1-1 2.6-2.7-.4L12 22.5l-2.2-1.6-2.7.4-1-2.6-2.5-1.1.4-2.7L2.4 12 4 9.8l-.4-2.7 2.5-1.1 1-2.6 2.7.4z';
const CHECK_PATH = 'M7.2 12.3l3 3 6.6-6.6';

export function verifiedSeal(label: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'seal');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  const title = document.createElementNS(SVG_NS, 'title');
  title.textContent = label;
  const seal = document.createElementNS(SVG_NS, 'path');
  seal.setAttribute('d', SEAL_PATH);
  seal.setAttribute('fill', '#2f6bff');
  const check = document.createElementNS(SVG_NS, 'path');
  check.setAttribute('d', CHECK_PATH);
  check.setAttribute('fill', 'none');
  check.setAttribute('stroke', '#ffffff');
  check.setAttribute('stroke-width', '2.4');
  check.setAttribute('stroke-linecap', 'round');
  check.setAttribute('stroke-linejoin', 'round');
  svg.append(title, seal, check);
  return svg;
}

/** The five-segment wear strip with a marker at `float`. */
function wearBar(float: number): HTMLElement {
  const bar = document.createElement('span');
  bar.className = 'wear';
  bar.setAttribute('role', 'img');
  bar.setAttribute('aria-label', `float ${float.toFixed(4)}`);
  for (const seg of WEAR_SEGMENTS) {
    const el = document.createElement('span');
    el.className = 'seg';
    el.style.left = `${seg.min * 100}%`;
    el.style.width = `${(seg.max - seg.min) * 100}%`;
    el.style.background = seg.color;
    bar.append(el);
  }
  const mark = document.createElement('span');
  mark.className = 'mark';
  mark.style.left = `${Math.min(1, Math.max(0, float)) * 100}%`;
  bar.append(mark);
  return bar;
}

export function opnskinStoreUrl(slug: string, surface: Surface): string {
  return tagged(`${SITE_URL}/store/${encodeURIComponent(slug)}`, surface);
}

export function opnskinOfferUrl(game: string, offerId: string, surface: Surface): string {
  return tagged(`${SITE_URL}/marketplace/${encodeURIComponent(game)}/skin/${encodeURIComponent(offerId)}`, surface);
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * A 30-day daily-low sparkline, same data as the marketplace chart. Blue line
 * with a faint area, low and high labelled on the right, last point marked.
 * Pure SVG in the shadow tree: no library, no external request.
 */
function sparkline(points: Array<{ p: number; d: string }>, format: (eur: number) => string, caption?: string): HTMLElement | null {
  const valid = points.filter((pt) => Number.isFinite(pt.p) && pt.p > 0);
  if (valid.length < 2) return null;
  const W = 220;
  const H = 44;
  const PAD_R = 64;
  const plotW = W - PAD_R;
  let min = Infinity;
  let max = -Infinity;
  for (const pt of valid) {
    if (pt.p < min) min = pt.p;
    if (pt.p > max) max = pt.p;
  }
  const span = max - min || max * 0.02 || 1;
  const x = (i: number) => (i / (valid.length - 1)) * plotW;
  const y = (p: number) => 4 + (H - 8) * (1 - (p - min) / span);

  let path = '';
  valid.forEach((pt, i) => {
    path += `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(pt.p).toFixed(1)}`;
  });
  const area = `${path}L${plotW.toFixed(1)},${H}L0,${H}Z`;

  const wrap = document.createElement('span');
  wrap.className = 'chart';
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(W));
  svg.setAttribute('height', String(H));
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', caption ?? '');

  const fill = document.createElementNS(SVG_NS, 'path');
  fill.setAttribute('d', area);
  fill.setAttribute('fill', 'rgba(47, 107, 255, .16)');
  const line = document.createElementNS(SVG_NS, 'path');
  line.setAttribute('d', path);
  line.setAttribute('fill', 'none');
  line.setAttribute('stroke', '#2f6bff');
  line.setAttribute('stroke-width', '1.5');
  line.setAttribute('stroke-linejoin', 'round');
  const last = valid[valid.length - 1];
  const dot = document.createElementNS(SVG_NS, 'circle');
  dot.setAttribute('cx', x(valid.length - 1).toFixed(1));
  dot.setAttribute('cy', y(last.p).toFixed(1));
  dot.setAttribute('r', '2.2');
  dot.setAttribute('fill', '#ffffff');

  const hi = document.createElementNS(SVG_NS, 'text');
  hi.setAttribute('x', String(plotW + 6));
  hi.setAttribute('y', '9');
  hi.setAttribute('class', 'axis');
  hi.textContent = format(max);
  const lo = document.createElementNS(SVG_NS, 'text');
  lo.setAttribute('x', String(plotW + 6));
  lo.setAttribute('y', String(H - 1));
  lo.setAttribute('class', 'axis');
  lo.textContent = format(min);

  svg.append(fill, line, dot, hi, lo);
  wrap.append(svg);
  if (caption) {
    const cap = document.createElement('span');
    cap.className = 'm';
    cap.style.display = 'block';
    cap.style.fontSize = '10px';
    cap.textContent = caption;
    wrap.append(cap);
  }
  return wrap;
}
