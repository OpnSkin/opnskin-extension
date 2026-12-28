import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelOutgoingTradeOffer } from '../src/steam/cancel-trade';
import { installChrome, type FakeChrome } from './support/chrome';

let browser: FakeChrome;
const steamAnswers = (body: string, status: number) => {
  const f = vi.fn(async (_url: string, _init: RequestInit) => new Response(body, { status }));
  vi.stubGlobal('fetch', f);
  return f;
};

beforeEach(() => {
  browser = installChrome();
  browser.cookies.sessionid = 'csrf1';
});
afterEach(() => vi.unstubAllGlobals());

describe('cancelling a sent offer on Steam', () => {
  it('posts the offer id with the session token', async () => {
    const f = steamAnswers('{"success":1}', 200);
    expect(await cancelOutgoingTradeOffer('777')).toEqual({ success: true });
    expect(f.mock.calls[0][0]).toBe('https://steamcommunity.com/tradeoffer/777/cancel');
    expect(f.mock.calls[0][1]).toMatchObject({ method: 'POST', credentials: 'include', body: 'sessionid=csrf1' });
  });
  it('takes an empty 200 as done', async () => {
    steamAnswers('', 200);
    expect((await cancelOutgoingTradeOffer('777')).success).toBe(true);
  });
  it.each([200, 500])('EResult 28 (HTTP %i) is never a cancel: the buyer may have accepted', async (status) => {
    steamAnswers('{"success":28}', status);
    expect(await cancelOutgoingTradeOffer('777')).toMatchObject({ success: false, alreadyAccepted: true });
  });
  it('EResult 42 says the offer is unknown, not cancelled', async () => {
    steamAnswers('{"success":42}', 500);
    expect(await cancelOutgoingTradeOffer('777')).toMatchObject({ success: false, noMatch: true });
  });
  it('an HTML error page is a failure', async () => {
    steamAnswers('<html>', 429);
    const r = await cancelOutgoingTradeOffer('777');
    expect(r).toEqual({ success: false, error: 'Steam EResult unknown (status 429)' });
  });
  it('a network failure is a failure, with its reason', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    expect(await cancelOutgoingTradeOffer('777')).toEqual({ success: false, error: 'offline' });
  });
  it('signed out of Steam: asks nothing of Steam', async () => {
    delete browser.cookies.sessionid;
    const f = steamAnswers('', 200);
    expect((await cancelOutgoingTradeOffer('777')).success).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });
});
