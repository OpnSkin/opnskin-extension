/**
 * Trade link sync: the extension reads the user's own trade link from Steam
 * (steamcommunity.com/my/tradeoffers/privacy) and saves it on their OpnSkin
 * account when it is missing or different.
 *
 * Why: a seller cannot list without one, and a user who regenerates their
 * link on Steam ("Create new URL") silently breaks every trade until they
 * paste the new one on the site. Here it just follows.
 *
 * Only when everything points at the same person:
 *   - signed in to OpnSkin, with a Steam account already bound to it (an
 *     email/Google account with no Steam yet would get Steam *linked* by a
 *     trade link: that stays an explicit click in the panel);
 *   - the browser's Steam session is that same account, and the link's
 *     partner id is that account too. The site checks the latter again
 *     (PUT /api/users/me rejects a link to another Steam account).
 * The link is only ever sent to opnskin.com, to the user's own account.
 */

import { getMe, updateProfile } from '../api/opnskin-client';
import { fetchOwnTradeUrl } from '../steam/own-account';
import { accountIdToSteamId64 } from './messages';
import { getSettings } from './settings';
import { captureError } from '../utils/sentry';

const LAST_KEY = 'opnskin_tradeurl_sync_at';
/** Steam's privacy page is read at most this often, unless forced (after sign-in). */
const INTERVAL_MS = 6 * 60 * 60 * 1000;

function partnerSteamId(tradeUrl: string): string | null {
  try {
    const partner = new URL(tradeUrl).searchParams.get('partner');
    return partner ? accountIdToSteamId64(partner) : null;
  } catch {
    return null;
  }
}

function sameLink(a: string | null | undefined, b: string): boolean {
  if (!a) return false;
  try {
    const x = new URL(a.replace(/&amp;/g, '&'));
    const y = new URL(b);
    return x.searchParams.get('partner') === y.searchParams.get('partner') && x.searchParams.get('token') === y.searchParams.get('token');
  } catch {
    return false;
  }
}

/** Returns 'saved' when the OpnSkin account was updated. */
export async function syncTradeUrl(force = false): Promise<'saved' | 'unchanged' | 'skipped'> {
  try {
    const settings = await getSettings();
    if (!settings.syncTradeUrl) return 'skipped';

    if (!force) {
      const last = ((await chrome.storage.local.get(LAST_KEY))[LAST_KEY] as number | undefined) ?? 0;
      if (Date.now() - last < INTERVAL_MS) return 'skipped';
    }

    const me = await getMe().catch(() => null);
    const expected = me?.loggedIn ? me.user?.steamId ?? null : null;
    if (!expected) return 'skipped';

    const own = await fetchOwnTradeUrl();
    await chrome.storage.local.set({ [LAST_KEY]: Date.now() });
    if (!own) return 'skipped';
    if (own.steamId !== expected || partnerSteamId(own.tradeUrl) !== expected) return 'skipped';
    if (sameLink(me?.user?.tradeUrl, own.tradeUrl)) return 'unchanged';

    await updateProfile({ tradeUrl: own.tradeUrl });
    console.log('[OPNSKIN] Trade link saved on the OpnSkin account');
    return 'saved';
  } catch (err) {
    captureError(err, { context: 'syncTradeUrl' });
    return 'skipped';
  }
}
