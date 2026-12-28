/** Skins.com and White.Market, on answers shaped like their published examples. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/sentry', () => ({ captureError: vi.fn() }));
vi.mock('../src/core/value-recorder', () => ({ browserSteamId: async () => 'me' }));
vi.mock('../src/steam/access-token', () => ({ getAccessToken: async () => ({ token: 't', steamId: 'me' }), clearAccessToken: async () => {} }));

import type { MarketApi, MarketSale } from '../src/markets/adapter';
import type { Market } from '../src/markets/keys';
import { offerFor, reportSentTrades } from '../src/markets/report-sent';
import { skinsApi, skinsSale, type SkinsTrade } from '../src/markets/skins';
import { partnerSteamId, tradeLinkWith, tradePartner } from '../src/markets/trade-link';
import { whitemarketApi, whiteSale, type WhiteDeal } from '../src/markets/whitemarket';

const LINK = 'https://steamcommunity.com/tradeoffer/new/?partner=52079950&token=AbCdEfGh';
type Seen = { call: string; body: any; headers: Record<string, string> };
let seen: Seen[] = [];

/** Answers each request; what is returned is the JSON, or [JSON, status]. */
function site(answer: (call: string, body: any, headers: Record<string, string>) => unknown) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call = `${init.method ?? 'GET'} ${u.pathname}`;
    seen.push({ call, body, headers: init.headers ?? {} });
    const r = answer(call, body, init.headers ?? {});
    const [json, status] = Array.isArray(r) ? r : [r, 200];
    return new Response(JSON.stringify(json), { status: status as number });
  }));
}

beforeEach(() => {
  seen = [];
  const session: Record<string, unknown> = {};
  vi.stubGlobal('chrome', { storage: { session: { get: async (k: string) => ({ [k]: session[k] }), set: async (o: object) => void Object.assign(session, o) } } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('trade links', () => {
  it('reads the partner of Steam’s own page only', () => {
    expect(tradePartner(LINK)).toBe('52079950');
    expect(partnerSteamId(LINK)).toBe('76561198012345678');
    expect(tradePartner('https://steamcommunity.com.evil.io/tradeoffer/new/?partner=1')).toBeNull();
    expect(tradePartner(null)).toBeNull();
  });
  it('opens with the item in it', () => {
    expect(new URL(tradeLinkWith(LINK, '45')).searchParams.get('for_item')).toBe('730_2_45');
  });
});

const deposit = (over: object = {}) => ({ id: 12345, asset_id: 30122589999, market_name: 'AK-47 | Redline (Field-Tested)', coin_value: 2500, status: 'active', ...over });
const trade = (over: Partial<SkinsTrade> = {}): SkinsTrade => ({
  id: 291452363, item_id: 288775416, total_value: 16300, status: 0,
  item: { asset_id: 45030133221, market_name: 'AWP | Asiimov (Well-Worn)', icon_url: 'abc' },
  metadata: { expires_at: 1790273000, trade_url: LINK }, ...over,
});

describe('Skins.com', () => {
  it('lists in cents with the key as a bearer, and follows the deposit id', async () => {
    site(() => ({ success: true, data: [{ deposit_id: 288775415, tracking_code: 'c' }] }));
    expect(await skinsApi('KEY').list('45059553777', 2500)).toEqual({ id: '288775415' });
    expect(seen).toEqual([{ call: 'POST /trading/deposit', body: { items: [{ asset_id: '45059553777', coin_value: 2500 }] }, headers: expect.objectContaining({ Authorization: 'Bearer KEY' }) }]);
  });

  it('waits for the listing when it is published a little later, and says why it was refused', async () => {
    vi.useFakeTimers();
    let status: object = { status: 'completed', error: null, deposit_id: 7 };
    site((c) => (c.startsWith('POST') ? { data: [{ deposit_id: null, tracking_code: 'c' }] } : { data: status }));
    const ok = skinsApi('KEY').list('1', 100);
    await vi.runAllTimersAsync();
    expect(await ok).toEqual({ id: '7' });
    status = { status: 'failed', error: 'Item is trade locked', deposit_id: null };
    const refused = expect(skinsApi('KEY').list('1', 100)).rejects.toThrow('Item is trade locked');
    await vi.runAllTimersAsync();
    await refused;
  });

  it('removing: already off sale is fine, bought there is an error to act on', async () => {
    let now = 'canceled';
    site((c) => (c.startsWith('POST') ? [{ success: false, message: "You don't have a cancellable deposit." }, 400] : { data: deposit({ status: now }) }));
    await expect(skinsApi('KEY').delist('12345')).resolves.toBeUndefined();
    now = 'matched';
    await expect(skinsApi('KEY').delist('12345')).rejects.toThrow('cancellable');
  });

  it('reads the sale as a step, with the link to send only while it is the seller’s turn', () => {
    expect(skinsSale(trade())).toMatchObject({ market: 'skins', listingId: '288775416', asset: '45030133221', priceCents: 16300, step: 1, wait: 'send', until: 1790273000000, sendTo: { tradeUrl: LINK, ref: '288775416' } });
    expect(skinsSale(trade({ status: 5 }))).toMatchObject({ step: 2, wait: 'buyer' });
    expect(skinsSale(trade({ status: 5 })).sendTo).toBeUndefined();
    expect(skinsSale(trade({ status: 13 }))).toMatchObject({ step: 3, wait: 'protection' });
    expect(skinsSale(trade({ metadata: { expires_at: null, trade_url: 'https://evil.io/tradeoffer/new/?partner=1' } })).sendTo).toBeUndefined();
  });

  it('an auction with a bid counts as sold, one without does not', async () => {
    let bids = 0;
    site((c) =>
      c === 'GET /trading/trades' ? { data: [], next_cursor: null }
      : c === 'GET /trading/deposits' ? { data: [deposit({ status: 'in_auction' })], next_cursor: null }
      : { data: [{ id: 12345, auction_number_of_bids: bids, auction_highest_bid: 2600, auction_ends_at: 1790276400 }], next_cursor: null });
    expect(await skinsApi('KEY').openSales()).toEqual([]);
    bids = 1;
    expect(await skinsApi('KEY').openSales()).toMatchObject([{ asset: '30122589999', listingId: '12345', priceCents: 2600, wait: 'site' }]);
  });

  it('checks the key without reading the balance', async () => {
    site(() => ({ data: { trade_url: LINK } }));
    expect(await skinsApi('KEY').account()).toEqual({ name: 'Skins.com', steamId: '76561198012345678' });
    expect(seen.map((s) => s.call)).toEqual(['GET /trading/user/settings']);
  });

  it('a listing gone from a full answer is gone; from an unreadable one, nothing is concluded', async () => {
    site(() => ({ data: [deposit()], next_cursor: null }));
    const followed = [{ asset: '30122589999', id: '12345' }, { asset: '9', id: '8' }];
    const now = await skinsApi('KEY').current(followed);
    expect(now.get('30122589999')).toEqual({ gone: false, id: '12345', priceCents: 2500 });
    expect(now.get('9')).toEqual({ gone: true });
    site(() => [{ message: 'busy' }, 503]);
    expect((await skinsApi('KEY').current(followed)).size).toBe(0);
  });
});

const deal = (over: Partial<WhiteDeal> = {}): WhiteDeal => ({
  id: 'deal-1', status: 'SELLER_SENDING_STEAM_OFFER', price: { value: '42.42', currency: 'USD' }, receiverTradeUrl: LINK,
  expiredAt: '2026-12-25T23:33:27+0000', settlementTimeAt: null, product: { id: 'prod-1' },
  item: { assetId: '34070244882', nameHash: 'AK-47 | Redline (Field-Tested)', description: { icon: 'https://x/y.png' } }, ...over,
});

describe('White.Market', () => {
  const opens = (token: string) => ({ data: { auth_token: { accessToken: token } } });

  it('lists by hand delivery, in dollars, opening one session for several calls', async () => {
    site((_c, b) => (b.query.includes('auth_token') ? opens('jwt') : { data: { market_new: { id: 'prod-1', deliveryType: 'MANUAL' } } }));
    const api = whitemarketApi('PARTNER');
    expect(await api.list('34070244882', 1155)).toEqual({ id: 'prod-1' });
    await api.list('34070244883', 1200);
    expect(seen.filter((s) => s.body.query.includes('auth_token'))).toHaveLength(1);
    expect(seen[0].headers['X-partner-token']).toBe('PARTNER');
    expect(seen[1]).toMatchObject({ headers: { Authorization: 'Bearer jwt' }, body: { variables: { asset: '34070244882', price: { value: '11.55', currency: 'USD' }, promise: 'HOURS12' } } });
    expect(seen[1].headers['X-partner-token']).toBeUndefined();
    expect(seen[1].body.query).toContain('deliveryType: MANUAL');
  });

  it('opens a new session when the kept one ran out, and passes a refusal on', async () => {
    let n = 0;
    site((_c, b, h) => (b.query.includes('auth_token') ? opens(`jwt${++n}`) : h.Authorization === 'Bearer jwt1' ? { errors: [{ message: 'Expired JWT Token' }] } : { data: { market_edit: { id: 'p' } } }));
    expect(await whitemarketApi('PARTNER').reprice('p', 500)).toEqual({ id: 'p' });
    site(() => ({ errors: [{ message: 'Profile not found.', extensions: { category: 'person.not_found' } }] }));
    await expect(whitemarketApi('WRONG').account()).rejects.toMatchObject({ message: 'Profile not found.', code: 'person.not_found' });
  });

  it('an access refusal hidden in a 200 warning is a refusal', async () => {
    site((_c, b) => (b.query.includes('auth_token') ? opens('jwt') : { data: { person_profile: null }, extensions: { warnings: [{ message: 'Access denied to this field.' }] } }));
    await expect(whitemarketApi('PARTNER').account()).rejects.toThrow('Access denied');
  });

  it('says when connecting that the account cannot sell yet', async () => {
    let profile: object = { steamId: '1', steamName: 'S', steamTradeUrl: null, canSell: true };
    site((_c, b) => (b.query.includes('auth_token') ? opens('jwt') : { data: { person_profile: profile } }));
    await expect(whitemarketApi('PARTNER').account()).rejects.toMatchObject({ code: 'TRADE_URL_REQUIRED' });
    profile = { steamId: '1', steamName: 'S', steamTradeUrl: LINK, canSell: false };
    await expect(whitemarketApi('PARTNER').account()).rejects.toMatchObject({ code: 'SELLER_BLOCKED' });
    profile = { steamId: '1', steamName: 'S', steamTradeUrl: LINK, canSell: true };
    expect(await whitemarketApi('PARTNER').account()).toEqual({ name: 'S', steamId: '1' });
  });

  it('their own extension missing gets a code, whatever the language', async () => {
    for (const message of ['Connecte l’extension Chrome pour continuer.', 'Connect the Chrome extension to continue.']) {
      site((_c, b) => (b.query.includes('auth_token') ? opens('jwt') : { errors: [{ message, extensions: { category: 'x' } }] }));
      await expect(whitemarketApi('PARTNER').list('1', 100)).rejects.toMatchObject({ code: 'CLIENT_MISSING' });
    }
  });

  it('removing: a listing that became a sale stays an error', async () => {
    let deals = [deal()];
    site((_c, b) =>
      b.query.includes('auth_token') ? opens('jwt')
      : b.query.includes('market_remove') ? { errors: [{ message: 'Product not found' }] }
      : b.query.includes('market_my') ? { data: { market_my: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } } } }
      : { data: { deal_seller_list: deals } });
    await expect(whitemarketApi('PARTNER').delist('prod-1')).rejects.toThrow('not found');
    deals = [];
    await expect(whitemarketApi('PARTNER').delist('prod-1')).resolves.toBeUndefined();
  });

  it('reads the deal as a step', () => {
    expect(whiteSale(deal())).toMatchObject({ step: 1, wait: 'send', priceCents: 4242, listingId: 'prod-1', sendTo: { ref: 'deal-1' }, until: Date.UTC(2026, 11, 25, 23, 33, 27) });
    expect(whiteSale(deal({ status: 'EXCHANGED', settlementTimeAt: '2027-01-01T00:00:00+0000' }))).toMatchObject({ step: 3, wait: 'protection', until: Date.UTC(2027, 0, 1) });
  });
});

describe('telling the site the trade was sent', () => {
  const sale: MarketSale = skinsSale(trade());
  const offer = (over: object = {}): any => ({ tradeofferid: '99', accountid_other: 52079950, trade_offer_state: 2, items_to_give: [{ assetid: '45030133221' }], ...over });

  it('only an offer of exactly that item, to that buyer, for nothing, confirmed', () => {
    expect(offerFor(sale, [offer()])?.tradeofferid).toBe('99');
    for (const wrong of [{ accountid_other: 1 }, { trade_offer_state: 9 }, { trade_offer_state: 7 }, { items_to_give: [{ assetid: '1' }] }, { items_to_receive: [{ assetid: '5' }] }, { items_to_give: [{ assetid: '45030133221' }, { assetid: '2' }] }]) {
      expect(offerFor(sale, [offer(wrong)])).toBeNull();
    }
  });

  it('reports it once found, and the sale moves on; a refusal leaves it to the next pass', async () => {
    site(() => ({ response: { trade_offers_sent: [offer()] } }));
    const reportSent = vi.fn(async () => {});
    const apis = new Map<Market, MarketApi>([['skins', { reportSent } as unknown as MarketApi]]);
    expect(await reportSentTrades([sale], apis)).toMatchObject([{ step: 2, wait: 'buyer', sendTo: undefined }]);
    expect(reportSent).toHaveBeenCalledWith('288775416', '99');
    reportSent.mockRejectedValueOnce(new Error('down'));
    expect(await reportSentTrades([sale], apis)).toEqual([sale]);
  });

  it('asks Steam nothing when no sale waits for it', async () => {
    site(() => ({}));
    await reportSentTrades([skinsSale(trade({ status: 5 }))], new Map());
    expect(seen).toEqual([]);
  });
});
