/**
 * Mission 1 & 5: JWT extraction from steamcommunity.com
 *
 * Fetches the Steam Web API token (JWT) from the steamcommunity.com homepage.
 * The token is embedded in the HTML as `data-loyalty_webapi_token`.
 * Cached in chrome.storage.session for 30 minutes: memory only, gone when the
 * browser closes, and readable by the service worker alone (content scripts are
 * not trusted contexts for storage.session). It used to sit in storage.local,
 * on disk and readable by every content script, long after it had expired.
 */
import { captureMessage } from '../utils/sentry';

const STORAGE_KEY = 'opnskin_access_token';
const TOKEN_TTL_MS = 30 * 60 * 1000; // 30 minutes

export interface AccessToken {
  token: string;
  steamId: string | null;
  updatedAt: number;
  /** ms, from the JWT's `exp` when known. */
  expiresAt?: number;
  /** Where it was read: the login cookie, the Store, or the old community page. */
  source?: 'cookie' | 'store' | 'page';
}

/**
 * Get a valid Steam Web API access token.
 * Returns cached token if fresh (< 30 min), otherwise fetches a new one.
 *
 * @param expectedSteamId - If provided, ensures the token belongs to this Steam ID.
 * @throws Error if user is not logged into Steam or token cannot be parsed.
 */
export async function getAccessToken(expectedSteamId?: string): Promise<AccessToken> {
  // Check for a fresh cached token
  dropLegacyCopy();
  const stored = await chrome.storage.session.get(STORAGE_KEY);
  const cached = stored[STORAGE_KEY] as AccessToken | undefined;

  // Reused when read under 30 minutes ago AND not expired. An expired token
  // used to be reused for the rest of those 30 minutes: Steam answered 401,
  // the login cookie was then skipped for an hour and the panel asked for a
  // Store permission or a reconnection the user did not need.
  const usable = (t: AccessToken | undefined) =>
    !!t?.token && (!expectedSteamId || expectedSteamId === t.steamId) &&
    t.updatedAt > Date.now() - TOKEN_TTL_MS && (t.expiresAt === undefined || t.expiresAt > Date.now() + 30_000);
  if (usable(cached) && (await stillSignedIn(cached!))) {
    console.log('[OPNSKIN] Using cached access token');
    return cached!;
  }

  // Since late November 2026 Steam no longer puts the token in the community
  // page's HTML: it is read from the Store's config endpoint, with the Store
  // session (csfloat/extension#422-424 hit the same change). That needs the
  // optional host permission on store.steampowered.com; the old community page
  // stays as a last resort.
  // First the Steam login cookie itself (steamLoginSecure = "<steamid>||<JWT>"):
  // no request, no new permission, and always the version the user's own
  // Steam tabs last renewed. Then the Store, then the old community page.
  console.log('[OPNSKIN] Reading the Steam access token...');
  const skipCookie = (((await chrome.storage.local.get(COOKIE_SKIP_KEY))[COOKIE_SKIP_KEY] as number | undefined) ?? 0) > Date.now();
  // An expired login cookie: loading the community page, as the extension
  // always did, makes Steam renew the session silently (a redirect through
  // its login refresh); the fresh cookie is then read again. The token is no
  // longer in that page's HTML, but the renewal still comes with the visit.
  let cookieTok = skipCookie ? null : await tokenFromLoginCookie();
  let steamNow: number | null = null;
  if (!cookieTok && !skipCookie) {
    const before = await chrome.cookies.get({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure' }).catch(() => null);
    steamNow = await renewByCommunityVisit();
    // Right after the visit, a token still valid by Steam's own clock is
    // taken, however close to its end. Steam only renews an expired session,
    // so asking for 5 more minutes here showed "refresh your Steam
    // connection" during the last 5 minutes of every 24 h (longer with a
    // computer clock running ahead). CSFloat fixed the same on 2026-11-29.
    cookieTok = await tokenFromLoginCookie({ now: steamNow ?? Date.now(), marginMs: 0 });
    // An expired cookie the visit did not renew: the user will see "refresh
    // your Steam connection". Counted (once a day) to know how often.
    if (!cookieTok && before?.value) await reportOnce('opnskin_token_renew_failed', 'Steam token: background visit did not renew an expired login cookie', 'warning');
  }
  const storeTok = cookieTok ? null : await tokenFromStore();
  const pageTok = cookieTok || storeTok ? null : await tokenFromCommunityPage();
  const found = cookieTok ?? storeTok ?? pageTok;
  const source: AccessToken['source'] = cookieTok ? 'cookie' : storeTok ? 'store' : pageTok ? 'page' : undefined;
  const token: string | null = found?.token ?? null;
  const steamId: string | null = found?.steamId ?? null;
  if (!token) {
    await reportTokenOutage();
    // A login cookie that exists (expired) or Store access already given: the
    // session needs renewing / a sign-in. Neither: the Store is the last resort.
    // Signed out or a session to renew: the user is asked to refresh Steam.
    // Only when Steam refuses the cookie's token (skipped) and the Store has
    // not been allowed yet is that permission asked for.
    // In Store mode with access given, it is the Store's own session (separate
    // from the community's) that is missing: renewed by a visit to the Store.
    if (skipCookie) throw new Error((await hasStoreAccess()) ? STORE_SESSION_EXPIRED : STORE_ACCESS_NEEDED);
    // An expired login cookie the visit could not renew, and no access to
    // login.steampowered.com yet: that access is what is missing.
    const left = await chrome.cookies.get({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure' }).catch(() => null);
    if (left?.value && !(await hasLoginAccess())) throw new Error(STEAM_LOGIN_ACCESS_NEEDED);
    throw new Error(STEAM_SESSION_EXPIRED);
  }
  if (steamId && expectedSteamId && steamId !== expectedSteamId) {
    throw new Error(
      `Steam account mismatch: expected ${expectedSteamId}, got ${steamId}`
    );
  }

  const exp = jwtPayload(token)?.exp;
  const accessToken: AccessToken = {
    token,
    steamId,
    updatedAt: Date.now(),
    // On the local clock: Steam's expiry shifted by how far the two clocks differ.
    ...(typeof exp === 'number' ? { expiresAt: exp * 1000 - (steamNow ? steamNow - Date.now() : 0) } : {}),
    source,
  };

  try {
    await saveAccessToken(accessToken);
  } catch (e) {
    console.error('[OPNSKIN] Failed to save access token:', e);
  }

  console.log(
    `[OPNSKIN] Access token fetched (steamId=${steamId ?? 'unknown'})`
  );
  return accessToken;
}

/** The error the panel recognises to offer "open Steam, then retry". */
export const STEAM_SESSION_EXPIRED = 'STEAM_SESSION_EXPIRED';

/**
 * Host permission that lets the background renewal work (required since
 * 3.2.2; optional, asked from the panel, in 3.2.1, as CSFloat's optional
 * *.steampowered.com "Enable Offer Tracking"; the panel's ask stays as a
 * fallback for a browser where it is missing). An expired
 * login cookie is renewed by Steam sending the community page request through
 * login.steampowered.com; without access to that host the browser blocks the
 * hop (CORS) and nothing is renewed.
 */
export const LOGIN_ORIGIN = 'https://login.steampowered.com/*';
/** The panel recognises it to offer turning automatic reconnection on. */
export const STEAM_LOGIN_ACCESS_NEEDED = 'STEAM_LOGIN_ACCESS_NEEDED';

export async function hasLoginAccess(): Promise<boolean> {
  return chrome.permissions.contains({ origins: [LOGIN_ORIGIN] }).catch(() => false);
}

/** The optional host permission the Store token needs. */
export const STORE_ORIGIN = 'https://store.steampowered.com/*';
/** The panel recognises it to ask for that permission. */
export const STORE_ACCESS_NEEDED = 'STEAM_STORE_ACCESS_NEEDED';
/** Store mode, access given, but no Store session (the Store's login is separate from the community's). */
export const STORE_SESSION_EXPIRED = 'STEAM_STORE_SESSION_EXPIRED';

export async function hasStoreAccess(): Promise<boolean> {
  return chrome.permissions.contains({ origins: [STORE_ORIGIN] }).catch(() => false);
}

/**
 * The access token in Steam's login cookie (steamcommunity.com,
 * steamLoginSecure = "<SteamID64>||<JWT>"), when it is not about to expire.
 * The same JWT Steam's own pages use as their Web API access token.
 */
async function tokenFromLoginCookie(
  { now = Date.now(), marginMs = 5 * 60_000 }: { now?: number; marginMs?: number } = {},
): Promise<{ token: string; steamId: string | null } | null> {
  try {
    const c = await chrome.cookies.get({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure' });
    if (!c?.value) return null;
    const [sid, jwt] = decodeURIComponent(c.value).split('||');
    if (!jwt || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jwt)) return null;
    const exp = jwtPayload(jwt)?.exp;
    if (typeof exp !== 'number' || exp * 1000 <= now + marginMs) return null;
    const steamId = steamIdFromJwt(jwt) ?? (/^7656119\d{10}$/.test(sid) ? sid : null);
    return { token: jwt, steamId };
  } catch {
    return null;
  }
}

/** store.steampowered.com/pointssummary/ajaxgetasyncconfig: { data: { webapi_token } } with a live Store session. */
async function tokenFromStore(): Promise<{ token: string; steamId: string | null } | null> {
  if (!(await hasStoreAccess())) return null;
  try {
    const r = await fetch('https://store.steampowered.com/pointssummary/ajaxgetasyncconfig', { credentials: 'include' });
    if (!r.ok) return null;
    const data = await r.json().catch(() => null);
    const token = data?.data?.webapi_token;
    if (typeof token !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(token)) return null;
    return { token, steamId: steamIdFromJwt(token) };
  } catch {
    return null;
  }
}

async function reportOnce(key: string, message: string, level: 'warning' | 'error'): Promise<void> {
  try {
    const last = ((await chrome.storage.local.get(key))[key] as number | undefined) ?? 0;
    if (Date.now() - last < 24 * 3600_000) return;
    await chrome.storage.local.set({ [key]: Date.now() });
    captureMessage(message, level);
  } catch {
    /* best effort */
  }
}

/**
 * A token read from the login cookie is only as good as the session behind
 * it: signed out (cookie gone) or another account, it is not reused, even if
 * the cookie-removal event was missed while the service worker slept.
 */
async function stillSignedIn(t: AccessToken): Promise<boolean> {
  if (t.source !== 'cookie') return true;
  const c = await chrome.cookies.get({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure' }).catch(() => null);
  const id = c?.value ? /^(7656119\d{10})/.exec(decodeURIComponent(c.value))?.[1] ?? null : null;
  return !!id && (!t.steamId || id === t.steamId);
}

/** The Accept header the community page needs to renew an expired session (redirect through login.steampowered.com/jwt/refresh). */
const PAGE_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9;q=0.8,application/signed-exchange;v=b3;q=0.7';

let renewing: Promise<number | null> | null = null;

/**
 * One community page load, shared by concurrent callers; never throws.
 * Resolves to Steam's clock (the response's Date header), null when unknown.
 */
function renewByCommunityVisit(): Promise<number | null> {
  if (!renewing) {
    renewing = fetch('https://steamcommunity.com/', { credentials: 'include', headers: { Accept: PAGE_ACCEPT } })
      .then((r) => Date.parse(r.headers.get('date') ?? '') || null)
      .catch(() => null)
      .finally(() => {
        renewing = null;
      });
  }
  return renewing;
}

/** The pre-November-2026 way: the token in the community home page's HTML. */
async function tokenFromCommunityPage(): Promise<{ token: string; steamId: string | null } | null> {
  try {
    const resp = await fetch('https://steamcommunity.com', { credentials: 'include', headers: { Accept: PAGE_ACCEPT } });
    if (!resp.ok) return null;
    const body = await resp.text();
    const token = /data-loyalty_webapi_token="&quot;([a-zA-Z0-9_.-]+)&quot;"/.exec(body)?.[1];
    return token ? { token, steamId: extractSteamId(body) ?? steamIdFromJwt(token) } : null;
  } catch {
    return null;
  }
}

const OUTAGE_KEY = 'opnskin_token_outage_reported';
const COOKIE_SKIP_KEY = 'opnskin_token_cookie_skip_until';

/**
 * No source gave a token although the browser holds a fresh Steam login
 * cookie: that is Steam changing something, not a signed-out user (late
 * November 2026 the page token vanished and users found out first). Sent to
 * Sentry once a day per browser, never with the token.
 */
async function reportTokenOutage(): Promise<void> {
  try {
    const c = await chrome.cookies.get({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure' });
    const jwt = c?.value ? decodeURIComponent(c.value).split('||')[1] : '';
    const exp = jwt ? jwtPayload(jwt)?.exp : undefined;
    // An expired or absent cookie is the ordinary case (renewal, sign-in): not reported.
    if (typeof exp !== 'number' || exp * 1000 < Date.now() + 5 * 60_000) return;
    const last = ((await chrome.storage.local.get(OUTAGE_KEY))[OUTAGE_KEY] as number | undefined) ?? 0;
    if (Date.now() - last < 24 * 3600_000) return;
    await chrome.storage.local.set({ [OUTAGE_KEY]: Date.now() });
    captureMessage(`Steam token: no source answered despite a fresh login cookie (store access: ${await hasStoreAccess()})`, 'error');
  } catch {
    /* best effort */
  }
}

function jwtPayload(jwt: string): { sub?: unknown; exp?: unknown } | null {
  try {
    const part = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(part.padEnd(part.length + ((4 - (part.length % 4)) % 4), '=')));
  } catch {
    return null;
  }
}

/** The Steam ID in a Steam access token (a JWT whose `sub` is the SteamID64). */
function steamIdFromJwt(jwt: string): string | null {
  const sub = jwtPayload(jwt)?.sub;
  return typeof sub === 'string' && /^7656119\d{10}$/.test(sub) ? sub : null;
}

/**
 * Extract the Steam ID from the page HTML.
 */
function extractSteamId(body: string): string | null {
  const match = /g_steamID = "(\d+?)"/.exec(body);
  return match?.[1] ?? null;
}

/**
 * Save the access token to chrome.storage.local.
 */
export async function saveAccessToken(accessToken: AccessToken): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEY]: accessToken });
}

/** Steam ID of the cached token, without fetching one. For the panel's status line. */
export async function getCachedSteamSession(): Promise<{ steamId: string | null; updatedAt: number | null }> {
  const cached = (await chrome.storage.session.get(STORAGE_KEY))[STORAGE_KEY] as AccessToken | undefined;
  return { steamId: cached?.steamId ?? null, updatedAt: cached?.updatedAt ?? null };
}

let legacyDropped = false;
/** Versions up to 2.4.1 kept the token in storage.local: remove that copy once. */
function dropLegacyCopy(): void {
  if (legacyDropped) return;
  legacyDropped = true;
  chrome.storage.local.remove(STORAGE_KEY).catch(() => {});
}

/**
 * Clear the cached access token (e.g., after a 401 error).
 */
/**
 * Drops the cached token. With `refusedBySteam` (a 401/403 from Steam's API)
 * and a token read from the login cookie, Steam stopped accepting those: the
 * cookie is skipped for an hour, so the Store (CSFloat's way since November
 * 2026) takes over instead of the same refused token coming back.
 */
export async function clearAccessToken(opts: { refusedBySteam?: boolean } = {}): Promise<void> {
  console.log('[OPNSKIN] Clearing cached access token');
  // Only Steam answering 401/403 to the cookie's token means Steam stopped
  // accepting it. A sign-out or an account switch just drops the token.
  if (opts.refusedBySteam) {
    const cached = (await chrome.storage.session.get(STORAGE_KEY).catch(() => ({})) as Record<string, AccessToken | undefined>)[STORAGE_KEY];
    if (cached?.source === 'cookie') await chrome.storage.local.set({ [COOKIE_SKIP_KEY]: Date.now() + 60 * 60_000 }).catch(() => {});
  }
  await chrome.storage.session.remove(STORAGE_KEY);
}
