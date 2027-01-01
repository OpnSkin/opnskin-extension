/**
 * Signs in to OpnSkin with the Steam account of this browser, without opening
 * a page. It is Steam's own OpenID login, the one opnskin.com uses: Steam's
 * confirmation page is read and confirmed here, because the user has just
 * clicked "Continue as ..." under that account's name. Only ever called from
 * that click. OpnSkin receives Steam's signed answer (which SteamID), never a
 * password, a cookie or a token.
 *
 * Whatever is not that simple case (signed out of Steam, another account, a
 * page we do not recognise) goes through a small Steam window instead.
 */
import { SITE_URL } from '../config';

const CONNECTED_PATH = '/extension/connected';
export const LOGIN_URL = `${SITE_URL}/api/auth/steam?redirect=${encodeURIComponent(CONNECTED_PATH)}`;
const STEAM_LOGIN = 'https://steamcommunity.com/openid/login';
/** storage.session: the id of the small Steam window, while one is open. */
export const LOGIN_WINDOW_KEY = 'opnskin_login_window';
const TIMEOUT_MS = 20_000;

/** ok: signed in. twofa: OpnSkin waits for the code. window: Steam needs the user. */
export type LoginResult = 'ok' | 'twofa' | 'banned' | 'window' | 'failed';

/** Where Steam's answer ended up on opnskin.com, read from the address. */
export function loginResultOf(address: string): LoginResult | null {
  const url = new URL(address);
  if (url.origin !== SITE_URL) return null;
  if (url.pathname === CONNECTED_PATH) return url.searchParams.get('twofa') === '1' ? 'twofa' : 'ok';
  if (url.pathname === '/login') return url.searchParams.get('error') === 'account_banned' ? 'banned' : 'failed';
  return null;
}

const isSteamLogin = (address: string): boolean => {
  const url = new URL(address);
  return `${url.origin}${url.pathname.replace(/\/$/, '')}` === STEAM_LOGIN;
};

/** Steam's confirmation form, or null when the page is anything else (signed out, an error). */
function confirmForm(html: string, address: string): FormData | null {
  if (!isSteamLogin(address)) return null;
  const form = new DOMParser().parseFromString(html, 'text/html').querySelector<HTMLFormElement>('form#openidForm');
  if (!form || !isSteamLogin(new URL(form.getAttribute('action') || address, address).href)) return null;
  return new FormData(form);
}

export async function signInQuietly(): Promise<LoginResult> {
  try {
    const page = await fetch(LOGIN_URL, { credentials: 'include', signal: AbortSignal.timeout(TIMEOUT_MS) });
    const form = confirmForm(await page.text(), page.url);
    if (!form) return loginResultOf(page.url) ?? 'window';
    const answer = await fetch(STEAM_LOGIN, { method: 'POST', body: form, credentials: 'include', signal: AbortSignal.timeout(TIMEOUT_MS) });
    return loginResultOf(answer.url) ?? 'window';
  } catch {
    return 'window';
  }
}

export type CodeResult = 'ok' | 'wrong' | 'expired' | 'locked' | 'banned' | 'failed';

/** The two-factor code, for an account that has it on. */
export async function sendLoginCode(code: string): Promise<CodeResult> {
  try {
    const res = await fetch(`${SITE_URL}/api/auth/2fa/verify`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    if (res.ok) return 'ok';
    if (res.status === 403) return 'banned';
    const answer = (await res.json().catch(() => null)) as { code?: string } | null;
    const known: Record<string, CodeResult> = { TOTP_INVALID: 'wrong', PENDING_EXPIRED: 'expired', TOTP_LOCKED: 'locked' };
    return known[answer?.code ?? ''] ?? 'failed';
  } catch {
    return 'failed';
  }
}
