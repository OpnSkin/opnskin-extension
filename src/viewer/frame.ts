/**
 * The 3D viewer's frame inside a Steam page.
 *
 * Steam's CSP lists the sites a page may frame, and viewer.opnskin.com is not
 * one of them; an extension page is exempt. So the overlay frames this page,
 * and this page frames the viewer. It frames nothing but the viewer: as a
 * web-accessible page, anyone could point it at a URL.
 */

import { VIEWER_URL } from '../core/viewer3d';

const src = new URLSearchParams(location.search).get('src') ?? '';
if (src.startsWith(`${VIEWER_URL}/?`)) {
  const frame = document.createElement('iframe');
  frame.src = src;
  frame.allow = 'fullscreen';
  frame.title = 'OpnSkin 3D';
  document.body.append(frame);
}
