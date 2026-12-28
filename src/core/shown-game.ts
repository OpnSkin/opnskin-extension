/**
 * Which game the panel and the Steam profile section show (CS2, Dota 2, Rust,
 * TF2). Each remembers its own choice: looking at someone's Rust inventory
 * does not change the seller's own screen.
 */
import { isSupportedApp } from './messages';

export const CS2 = 730;

const KEYS = { panel: 'opnskin_panel_game', profile: 'opnskin_profile_game' } as const;
/** The games whose curve the background keeps up: CS2, and every other one shown in the panel with items in it. */
const FOLLOWED_KEY = 'opnskin_value_games';

export async function getShownGame(where: keyof typeof KEYS): Promise<number> {
  try {
    const app = Number((await chrome.storage.local.get(KEYS[where]))[KEYS[where]]);
    return isSupportedApp(app) ? app : CS2;
  } catch {
    return CS2;
  }
}

export function setShownGame(where: keyof typeof KEYS, appId: number): void {
  chrome.storage.local.set({ [KEYS[where]]: appId }).catch(() => {});
}

export async function followedGames(): Promise<number[]> {
  const kept = (await chrome.storage.local.get(FOLLOWED_KEY))[FOLLOWED_KEY] as number[] | undefined;
  return [CS2, ...(kept ?? []).filter((app) => app !== CS2 && isSupportedApp(app))];
}

export async function followGame(appId: number): Promise<void> {
  const games = await followedGames();
  if (!games.includes(appId)) await chrome.storage.local.set({ [FOLLOWED_KEY]: [...games.slice(1), appId] });
}

/** Storage key of an account's data in one game: the bare Steam id for CS2, as before the other games. */
export const accountKey = (steamId: string, appId: number) => (appId === CS2 ? steamId : `${steamId}:${appId}`);
