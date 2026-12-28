/**
 * Follows the Steam account signed in to the browser. When it changes (the user
 * switches account on steamcommunity.com), whatever belonged to the previous
 * account is dropped: the cached access token (trade monitoring would keep
 * reading the old account's offers for up to 30 minutes), the inventory value
 * read on its inventory page, and the side panel reloads.
 *
 * The signal is the steamLoginSecure cookie (the `cookies` permission is
 * already there for the trade assistant): its value starts with the SteamID64.
 * Steam rewrites it on every session refresh, so only a different SteamID
 * counts as a switch.
 */

import { clearAccessToken } from '../steam/access-token';

const LAST_KEY = 'opnskin_steam_session_id';
const INVENTORY_VALUE_KEY = 'opnskin_inventory_value';

function steamIdOf(value: string): string | null {
  return /^(7656119\d{10})/.exec(decodeURIComponent(value))?.[1] ?? null;
}

async function lastKnown(): Promise<string | null | undefined> {
  return (await chrome.storage.session.get(LAST_KEY))[LAST_KEY] as string | null | undefined;
}

async function onAccount(steamId: string | null): Promise<void> {
  const prev = await lastKnown();
  await chrome.storage.session.set({ [LAST_KEY]: steamId });
  if (prev === undefined || prev === steamId) return; // first reading, or the same account refreshed
  console.log(`[OPNSKIN] Steam account changed: ${prev ?? 'signed out'} -> ${steamId ?? 'signed out'}`);
  await clearAccessToken();
  const snap = (await chrome.storage.local.get(INVENTORY_VALUE_KEY))[INVENTORY_VALUE_KEY] as { steamId?: string | null } | undefined;
  if (snap && snap.steamId !== steamId) await chrome.storage.local.remove(INVENTORY_VALUE_KEY);
  chrome.runtime.sendMessage({ type: 'SP_AUTH_CHANGED' }).catch(() => {});
}

export function watchSteamSession(): void {
  if (!chrome.cookies?.onChanged) return;
  // Where we start from, so the first change seen is compared with something.
  chrome.cookies
    .get({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure' })
    .then((c) => (c ? steamIdOf(c.value) : null))
    .then(async (id) => {
      if ((await lastKnown()) === undefined) await chrome.storage.session.set({ [LAST_KEY]: id });
    })
    .catch(() => {});
  chrome.cookies.onChanged.addListener(({ cookie, removed, cause }) => {
    if (cookie.name !== 'steamLoginSecure' || !cookie.domain.endsWith('steamcommunity.com')) return;
    // A cookie being overwritten fires "removed" then the new value: wait for the new one.
    if (removed && cause === 'overwrite') return;
    onAccount(removed ? null : steamIdOf(cookie.value)).catch(() => {});
  });
}
