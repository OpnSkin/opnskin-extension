import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installChrome, steamJwt, type FakeChrome } from './support/chrome';

vi.mock('../src/utils/sentry', () => ({ captureMessage: vi.fn() }));

const ME = '76561198000000001';
const OTHER = '76561198000000002';
const HOUR = 3_600_000;
const KEY = 'opnskin_access_token';
const loginCookie = (id: string, expiresAt: number) => encodeURIComponent(`${id}||${steamJwt(id, expiresAt)}`);

let browser: FakeChrome;
let steam: typeof import('../src/steam/access-token');
/** Answers per host; anything else is a 404. */
const network = (answers: Record<string, () => Response>) => {
  const f = vi.fn(async (url: string) => answers[new URL(url).host]?.() ?? new Response('', { status: 404 }));
  vi.stubGlobal('fetch', f);
  return f;
};

beforeEach(async () => {
  vi.resetModules();
  browser = installChrome();
  steam = await import('../src/steam/access-token');
});
afterEach(() => vi.unstubAllGlobals());

describe('the Steam access token', () => {
  it('comes from the login cookie, without any request, and stays in session storage', async () => {
    browser.cookies.steamLoginSecure = loginCookie(ME, Date.now() + HOUR);
    const f = network({});
    expect(await steam.getAccessToken()).toMatchObject({ steamId: ME, source: 'cookie' });
    expect(f).not.toHaveBeenCalled();
    expect(browser.session[KEY]).toBeDefined();
    expect(JSON.stringify(browser.local)).not.toContain('eyJ');
  });
  it('is not reused once the user signed out of Steam', async () => {
    browser.cookies.steamLoginSecure = loginCookie(ME, Date.now() + HOUR);
    network({});
    await steam.getAccessToken();
    delete browser.cookies.steamLoginSecure;
    await expect(steam.getAccessToken()).rejects.toThrow(steam.STEAM_SESSION_EXPIRED);
  });
  it('follows an account switch', async () => {
    browser.cookies.steamLoginSecure = loginCookie(ME, Date.now() + HOUR);
    network({});
    await steam.getAccessToken();
    browser.cookies.steamLoginSecure = loginCookie(OTHER, Date.now() + HOUR);
    expect((await steam.getAccessToken()).steamId).toBe(OTHER);
  });
  it('refuses the token of another account than the one asked for', async () => {
    browser.cookies.steamLoginSecure = loginCookie(OTHER, Date.now() + HOUR);
    network({});
    await expect(steam.getAccessToken(ME)).rejects.toThrow('mismatch');
    expect(browser.session[KEY]).toBeUndefined();
  });
  it('renews an expired login by visiting the community once', async () => {
    browser.cookies.steamLoginSecure = loginCookie(ME, Date.now() - HOUR);
    const f = network({
      'steamcommunity.com': () => {
        browser.cookies.steamLoginSecure = loginCookie(ME, Date.now() + HOUR);
        return new Response('');
      },
    });
    expect(await steam.getAccessToken()).toMatchObject({ steamId: ME, source: 'cookie' });
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('asks for the login permission when the renewal is blocked without it', async () => {
    browser.cookies.steamLoginSecure = loginCookie(ME, Date.now() - HOUR);
    network({});
    await expect(steam.getAccessToken()).rejects.toThrow(steam.STEAM_LOGIN_ACCESS_NEEDED);
    browser.origins.add(steam.LOGIN_ORIGIN);
    await expect(steam.getAccessToken()).rejects.toThrow(steam.STEAM_SESSION_EXPIRED);
  });
  it('a cookie token Steam refused is skipped, and the Store takes over', async () => {
    browser.cookies.steamLoginSecure = loginCookie(ME, Date.now() + HOUR);
    network({ 'store.steampowered.com': () => Response.json({ data: { webapi_token: steamJwt(ME, Date.now() + HOUR) } }) });
    await steam.getAccessToken();
    await steam.clearAccessToken({ refusedBySteam: true });
    await expect(steam.getAccessToken()).rejects.toThrow(steam.STORE_ACCESS_NEEDED);
    browser.origins.add(steam.STORE_ORIGIN);
    expect(await steam.getAccessToken()).toMatchObject({ steamId: ME, source: 'store' });
  });
});
