/**
 * How the other party of a trade is described, shared by the offers list and
 * the trade page.
 *
 *  - An OpnSkin member gets a line: "OpnSkin seller ✓ · 12 sales · since
 *    2026-03", the ✓ being the blue verified seal when their identity is
 *    verified, linking to their shop when they have one. Facts only, the
 *    same ones the public shop page shows.
 *  - The scam pattern, a lopsided offer from a days-old Steam account, gets
 *    one amber line. It fires on both conditions together, never on age
 *    alone: plenty of honest people have new accounts.
 */

import type { TraderInfo } from '../core/messages';
import { formatPrice, t } from '../core/format';
import type { Part } from './ui';
import { opnskinStoreUrl, Surface } from './ui';

const DAY = 24 * 60 * 60;
export const YOUNG_ACCOUNT_DAYS = 90;

export function accountAgeDays(info: TraderInfo | undefined, now = Date.now()): number | null {
  if (!info || info.created === null) return null;
  return Math.max(0, Math.floor((now / 1000 - info.created) / DAY));
}

export function memberParts(info: TraderInfo | undefined, surface: Surface): Part[] {
  if (!info?.member) return [];
  const parts: Part[] = [];
  const label = t('cpOpnskinSeller', 'OpnSkin seller');
  if (info.store) parts.push({ kind: 'link', text: label, href: opnskinStoreUrl(info.store, surface) });
  else parts.push({ kind: 'value', text: label });
  // Identity-verified members get the blue seal right after their name, the
  // way every social network marks a verified account; the words live in the
  // tooltip.
  if (info.verified) parts.push({ kind: 'verified', label: t('cpIdentityVerified', 'identity verified') });
  parts.push({ kind: 'sep' });
  parts.push({ kind: 'muted', text: t('cpSalesCount', '$1 sales', [String(info.sales)]) });
  if (info.since) {
    parts.push({ kind: 'sep' });
    parts.push({ kind: 'muted', text: t('cpMemberSince', 'since $1', [info.since.slice(0, 7)]) });
  }
  return parts;
}

/**
 * Amber warning when you give clearly more than you get AND the partner's
 * Steam account is younger than three months. `give`/`get` in EUR.
 */
export function scamWarningParts(info: TraderInfo | undefined, give: number, get: number): Part[] {
  const age = accountAgeDays(info);
  if (age === null || age >= YOUNG_ACCOUNT_DAYS) return [];
  const gap = give - get;
  if (give <= 0 || gap < Math.max(5, give * 0.2)) return [];
  return [
    {
      kind: 'value',
      tone: 'warn',
      text: t('cpYoungAccountWarning', 'Steam account is $1 days old and you give $2 more than you get. Common scam pattern.', [String(age), formatPrice(gap)]),
    },
  ];
}
