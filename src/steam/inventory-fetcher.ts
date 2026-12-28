import type { SteamInventoryPage } from './steam-types';
import { SITE_TAB_PATTERNS } from '../config';
import { getAccessToken, AccessToken } from './access-token';
import { getOpnSkinSteamId, notifyInventory } from '../api/opnskin-client';
import { captureError } from '../utils/sentry';
import { addClassMap } from '../core/price-cache';

type FullInventory = Required<Pick<SteamInventoryPage, 'assets' | 'descriptions' | 'asset_properties'>>;

/**
 * The site refuses a request body over 10 MB. An
 * item takes about 2.8 kB: past this, the pages read so far are sent rather
 * than a whole that would be refused.
 */
const MAX_UPLOAD_CHARS = 9_000_000;

/**
 * Fetch inventory via steamcommunity.com/inventory/ with user's cookies.
 * Sell page triggers this on demand; server enforces 20 min write cooldown.
 */
async function fetchSteamInventory(steamId: string, appid: string, contextid: string): Promise<FullInventory> {
  const base = `https://steamcommunity.com/inventory/${steamId}/${appid}/${contextid}?l=english&count=2000`;
  const merged: FullInventory = { assets: [], descriptions: [], asset_properties: [] };
  let more = true;
  let startAssetId: string | undefined;
  let safety = 0;
  let size = 0;

  while (more && safety < 15) {
    safety++;
    const url = startAssetId ? `${base}&start_assetid=${startAssetId}` : base;

    const resp = await fetch(url, {
      credentials: 'include',
      headers: {
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });

    if (!resp.ok) {
      throw new Error(`Steam inventory HTTP ${resp.status}`);
    }

    const page: SteamInventoryPage | null = await resp.json();

    size += JSON.stringify(page).length;
    if (safety > 1 && size > MAX_UPLOAD_CHARS) {
      console.warn(`[OPNSKIN] Inventory too large to send whole: first ${merged.assets.length} items only`);
      break;
    }

    if (page?.assets?.length) merged.assets.push(...page.assets);
    if (page?.descriptions?.length) merged.descriptions.push(...page.descriptions);
    if (page?.asset_properties?.length) merged.asset_properties.push(...page.asset_properties);

    startAssetId = page?.last_assetid;
    // Without a place to continue from, asking again would return the same page.
    more = !!startAssetId && (!!page?.more_items || !!page?.more);
  }

  return merged;
}

async function notifySellTabs(result: { ok: true } | { ok: false; error: string }): Promise<void> {
  try {
    const tabs = await chrome.tabs.query({ url: SITE_TAB_PATTERNS });
    for (const tab of tabs) {
      if (tab.id) {
        chrome.tabs
          .sendMessage(tab.id, {
            type: result.ok ? 'SELL_INVENTORY_SYNCED' : 'SELL_INVENTORY_SYNC_FAILED',
            error: result.ok ? undefined : result.error,
          })
          .catch(() => {});
      }
    }
  } catch {
    /* tabs API may not be available */
  }
}

const GAME_CONTEXTS: Record<string, string> = {
  '730': '2',
  '570': '2',
  '252490': '2',
  '440': '2',
};

export async function fetchAndSyncInventory(force = false, appid = '730'): Promise<void> {
  const contextid = GAME_CONTEXTS[appid] || '2';
  console.log(`[OPNSKIN] Sell inventory sync (force=${force}, appid=${appid})...`);

  const expectedSteamId = await getOpnSkinSteamId();
  if (!expectedSteamId) {
    const err = new Error('Not logged into OpnSkin or Steam account not linked.');
    await notifySellTabs({ ok: false, error: err.message });
    throw err;
  }

  let accessToken: AccessToken;
  try {
    accessToken = await getAccessToken(expectedSteamId);
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : 'Cannot sync inventory: not logged into Steam.';
    console.log('[OPNSKIN]', message);
    await notifySellTabs({ ok: false, error: message });
    throw err instanceof Error ? err : new Error(message);
  }

  const browserSteamId = accessToken.steamId;
  if (!browserSteamId) {
    const err = new Error('Cannot sync inventory: no Steam ID in browser session.');
    await notifySellTabs({ ok: false, error: err.message });
    throw err;
  }

  if (browserSteamId !== expectedSteamId) {
    const err = new Error(
      `Steam account mismatch: OpnSkin is linked to ${expectedSteamId}, but Steam in this browser is ${browserSteamId}. Log into the correct Steam account or switch OpnSkin profile.`
    );
    await notifySellTabs({ ok: false, error: err.message });
    throw err;
  }

  try {
    const steamData = await fetchSteamInventory(browserSteamId, appid, contextid);

    // Teach the companion which class ids map to which market names, so the
    // trade offers list (class ids only) can be valued later. Best effort.
    const classEntries: Record<string, string> = {};
    for (const d of steamData.descriptions) {
      if (d?.classid && d?.market_hash_name) classEntries[`${d.classid}_${d.instanceid ?? '0'}`] = d.market_hash_name;
    }
    addClassMap(Number(appid), classEntries).catch(() => {});

    const payload = {
      app_id: appid,
      synced_steam_id: browserSteamId,
      assets: steamData.assets,
      descriptions: steamData.descriptions,
      asset_properties: steamData.asset_properties,
      force,
    };

    const result = await notifyInventory(payload);
    if (result.cooldownSkipped) {
      console.log(
        `[OPNSKIN] Inventory cache write skipped (cooldown${result.retryAfterSec ? `, retry in ${result.retryAfterSec}s` : ''}), using existing cache`
      );
    } else {
      console.log(`[OPNSKIN] notifyInventory result:`, result);
    }

    await notifySellTabs({ ok: true });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Inventory fetch failed';
    console.error(`[OPNSKIN] Inventory fetch error:`, err);
    captureError(err instanceof Error ? err : new Error(message), {
      context: 'fetchAndSyncInventory',
    });
    await notifySellTabs({ ok: false, error: message });
    throw err instanceof Error ? err : new Error(message);
  }
}
