/**
 * The CS2 3D viewer (viewer.opnskin.com), opened in a new tab from Steam.
 *
 * CS2's masked inspect link carries the whole item (def, paint, seed, float,
 * stickers, charms) as a hex blob, and the viewer decodes it in the browser:
 * opening `?inspectlink=` is all it needs. The classic S…A…D / M…A…D form only
 * points at an asset and needs Steam's game coordinator, so it gets no button.
 *
 * Which items get one is decided here, offline, from the blob's def and paint
 * indexes: the viewer renders painted weapons, knives and gloves. Stickers,
 * charms, agents and vanilla knives carry a masked link too, but are not a
 * skin on a model. Same rule as the site's lib/viewer-3d.ts.
 */

export const VIEWER_URL = 'https://viewer.opnskin.com';

const MASKED_RE = /csgo_econ_action_preview(?:%20|\s|\+)%?([0-9A-Fa-f]{10,})$/i;

// Glove def indexes: Broken Fang, then Bloodhound through Hydra and Sport.
const GLOVES = new Set([4725, 5027, 5028, 5029, 5030, 5031, 5032, 5033, 5034, 5035]);

/** Every weapon is below 100 (Zeus x27 is 31), every knife 500-599. */
function isModelWithSkin(defIndex: number, paintIndex: number): boolean {
  if (paintIndex <= 0) return false;
  return (defIndex > 0 && defIndex < 100) || (defIndex >= 500 && defIndex < 600) || GLOVES.has(defIndex);
}

/**
 * Def and paint index out of the blob: [key byte] [CEconItemPreviewDataBlock
 * XOR'd with the key] [4-byte checksum]. Only the top-level varint fields 3
 * and 4 are read; everything else is skipped by wire type.
 */
export function previewIndexes(hex: string): { defIndex: number; paintIndex: number } | null {
  if (hex.length % 2 !== 0 || hex.length < 12) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const key = bytes[0];
  const end = bytes.length - 4;
  let pos = 1;
  const byte = () => bytes[pos++] ^ key;
  const varint = (): number | null => {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 10; i++) {
      if (pos >= end) return null;
      const b = byte();
      value += (b & 0x7f) * scale;
      if ((b & 0x80) === 0) return value;
      scale *= 128;
    }
    return null;
  };

  let defIndex = 0;
  let paintIndex = 0;
  while (pos < end) {
    const tag = varint();
    if (tag === null) return null;
    const field = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (wireType === 0) {
      const v = varint();
      if (v === null) return null;
      if (field === 3) defIndex = v;
      else if (field === 4) paintIndex = v;
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 2) {
      const len = varint();
      if (len === null) return null;
      pos += len;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      return null;
    }
  }
  return pos === end && defIndex > 0 ? { defIndex, paintIndex } : null;
}

/** Whether the viewer can show the item behind this inspect link. */
export function isViewable3D(link: string | null | undefined): link is string {
  const hex = link ? MASKED_RE.exec(link.trim())?.[1] : undefined;
  if (!hex) return false;
  const ids = previewIndexes(hex);
  return !!ids && isModelWithSkin(ids.defIndex, ids.paintIndex);
}

/**
 * The viewer's page for an inspect link, in the browser's language. Embed
 * mode (`embed: true`) is the viewer without its own chrome, for the overlay.
 */
export function viewer3DUrl(link: string, { embed = false }: { embed?: boolean } = {}): string {
  const q = new URLSearchParams({ inspectlink: link.trim() });
  if (embed) q.set('embed', '1');
  try {
    // The viewer speaks OpnSkin's languages under the same two-letter codes.
    q.set('lang', chrome.i18n.getUILanguage().slice(0, 2).toLowerCase());
  } catch {
    /* no language: the viewer picks one */
  }
  return `${VIEWER_URL}/?${q}`;
}
