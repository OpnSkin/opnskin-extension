/**
 * Reads about the signed-in Steam account, for the side panel. Both requests
 * go to steamcommunity.com with the browser's own Steam session, read one
 * page, and send nothing anywhere: the panel shows the result and the user
 * decides what to do with it (sign in, save the trade link).
 */

const STEAM_ID64 = /^7656119\d{10}$/;

export interface SteamPersona {
  steamId: string;
  name: string | null;
  avatar: string | null;
}

/** Name and avatar of a Steam account, from its public profile XML. */
export async function fetchPersona(steamId: string): Promise<SteamPersona | null> {
  if (!STEAM_ID64.test(steamId)) return null;
  try {
    const resp = await fetch(`https://steamcommunity.com/profiles/${steamId}/?xml=1`, { credentials: 'omit' });
    if (!resp.ok) return null;
    const xml = await resp.text();
    const pick = (tag: string) => {
      const m = new RegExp(`<${tag}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>`).exec(xml);
      return m ? m[1].trim() : null;
    };
    return { steamId, name: pick('steamID'), avatar: pick('avatarMedium') ?? pick('avatarIcon') };
  } catch {
    return null;
  }
}

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/**
 * The trade link of the account signed in to Steam in this browser, read from
 * Steam's own "Who can send me trade offers" page. Null when signed out or
 * when Steam changes the page.
 */
export async function fetchOwnTradeUrl(): Promise<{ tradeUrl: string; steamId: string | null } | null> {
  try {
    const resp = await fetch('https://steamcommunity.com/my/tradeoffers/privacy', { credentials: 'include' });
    if (!resp.ok) return null;
    const html = await resp.text();
    const m =
      /id="trade_offer_access_url"[^>]*value="([^"]+)"/.exec(html) ??
      /value="([^"]+)"[^>]*id="trade_offer_access_url"/.exec(html);
    if (!m) return null;
    const tradeUrl = decodeEntities(m[1]);
    if (!/^https:\/\/steamcommunity\.com\/tradeoffer\/new\/\?partner=\d+&token=[\w-]+$/.test(tradeUrl)) return null;
    const steamId = /g_steamID = "(\d+)"/.exec(html)?.[1] ?? null;
    return { tradeUrl, steamId };
  } catch {
    return null;
  }
}
