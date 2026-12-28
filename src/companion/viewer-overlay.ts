/**
 * The 3D viewer over the Steam page, where the item is, instead of a new tab.
 *
 * The 3D icons stay plain links to the viewer's own page, so a middle click or
 * a Ctrl/Cmd click still opens a tab; a plain click opens this overlay. It
 * frames the extension's viewer/frame.html, which frames the viewer (Steam's
 * CSP does not allow framing the viewer directly; see src/viewer/frame.ts).
 */

import { t } from '../core/format';
import { VIEWER_URL } from '../core/viewer3d';

const FONT = '"Motiva Sans", Arial, Helvetica, sans-serif';

const CSS = `
  :host { all: initial; position: fixed; inset: 0; z-index: 2147483000; font-family: ${FONT}; }
  .backdrop { position: absolute; inset: 0; background: rgba(0, 0, 0, .72); }
  .dialog { position: absolute; inset: 0; margin: auto; width: min(1200px, 94vw); height: min(780px, 88vh);
            display: flex; flex-direction: column; background: #0e1116; border-radius: 6px; overflow: hidden;
            box-shadow: 0 24px 80px rgba(0, 0, 0, .6), 0 0 0 1px rgba(255, 255, 255, .08); }
  .bar { display: flex; align-items: center; gap: 12px; padding: 0 8px 0 14px; height: 40px; flex: none;
         background: #171a21; color: #c6d4df; font-size: 13px; }
  .bar .w { font-weight: 600; letter-spacing: .2px; }
  .bar .w1 { color: #ffffff; }
  .bar .w2 { color: #2f6bff; }
  .bar .name { color: #8f98a0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bar .grow { flex: 1; }
  .bar a, .bar button { all: unset; cursor: pointer; color: #8f98a0; font-size: 12px; padding: 4px 8px; border-radius: 3px; }
  .bar a:hover, .bar button:hover { color: #ffffff; background: rgba(255, 255, 255, .08); }
  .bar button.x { font-size: 18px; line-height: 18px; padding: 4px 9px; }
  iframe { flex: 1; width: 100%; border: 0; display: block; background: #0e1116; }
`;

let current: HTMLElement | null = null;

function onKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || !current) return;
  e.stopPropagation();
  closeViewer3D();
}

export function closeViewer3D(): void {
  current?.remove();
  current = null;
  document.removeEventListener('keydown', onKey, true);
}

/** Open the viewer over the page; `pageUrl` is the viewer's full page, for the new-tab link. */
export function openViewer3D(pageUrl: string, itemName?: string | null): void {
  closeViewer3D();
  const embed = new URL(pageUrl);
  embed.searchParams.set('embed', '1');

  const host = document.createElement('opnskin-viewer');
  host.setAttribute('data-opnskin', 'overlay');
  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = CSS;

  const backdrop = document.createElement('div');
  backdrop.className = 'backdrop';
  backdrop.addEventListener('click', closeViewer3D);

  const dialog = document.createElement('div');
  dialog.className = 'dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');

  const bar = document.createElement('div');
  bar.className = 'bar';
  const mark = document.createElement('span');
  mark.className = 'w';
  const opn = document.createElement('span');
  opn.className = 'w1';
  opn.textContent = 'Opn';
  const skin = document.createElement('span');
  skin.className = 'w2';
  skin.textContent = 'Skin';
  mark.append(opn, skin, document.createTextNode(' 3D'));
  bar.append(mark);
  if (itemName) {
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = itemName;
    bar.append(name);
  }
  const grow = document.createElement('span');
  grow.className = 'grow';
  const tab = document.createElement('a');
  tab.href = pageUrl;
  tab.target = '_blank';
  tab.rel = 'noopener';
  tab.textContent = t('cpOpenInNewTab', 'Open in a new tab');
  tab.addEventListener('click', () => closeViewer3D());
  const close = document.createElement('button');
  close.className = 'x';
  close.type = 'button';
  close.textContent = '×';
  close.setAttribute('aria-label', t('cpClose', 'Close'));
  close.addEventListener('click', closeViewer3D);
  bar.append(grow, tab, close);

  const frame = document.createElement('iframe');
  frame.src = `${chrome.runtime.getURL('viewer/frame.html')}?src=${encodeURIComponent(embed.toString())}`;
  frame.allow = 'fullscreen';
  frame.title = 'OpnSkin 3D';

  dialog.append(bar, frame);
  root.append(style, backdrop, dialog);
  // Steam's page handlers never see a click or a key meant for the viewer.
  for (const type of ['mousedown', 'mouseup', 'click', 'dblclick', 'wheel', 'keydown', 'touchstart']) {
    host.addEventListener(type, (e) => e.stopPropagation());
  }
  document.body.append(host);
  current = host;
  document.addEventListener('keydown', onKey, true);
}

/**
 * Plain clicks on a viewer link inside `host` (a 3D icon or button, in its
 * shadow root) open the overlay; modified and middle clicks keep the link's
 * new tab.
 */
export function bindViewer3D(host: HTMLElement, itemName?: string | null): void {
  host.addEventListener('click', (e) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const a = e.composedPath().find((n): n is HTMLAnchorElement => n instanceof HTMLAnchorElement);
    if (!a || !a.href.startsWith(`${VIEWER_URL}/`)) return;
    e.preventDefault();
    openViewer3D(a.href, itemName);
  });
}
