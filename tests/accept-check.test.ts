import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ active: vi.fn(), offer: vi.fn() }));
vi.mock('../src/api/opnskin-client', () => ({ fetchActiveTrades: m.active }));
vi.mock('../src/steam/trade-offer', () => ({ fetchTradeOffer: m.offer }));

import { purchaseDeliveredBy } from '../src/steam/accept-check';

const SELLER = '76561197960265729'; // account id 1
const purchase = (over: object = {}) => ({ transactionId: 'tx1', role: 'buyer', status: 'TRADE_SENT', tradeOfferId: '777', expectedAssetId: 'A1', otherSteamId: SELLER, ...over });
const offer = (over: object = {}) => ({ tradeofferid: '777', accountid_other: 1, is_our_offer: false, trade_offer_state: 2, items_to_receive: [{ assetid: 'A1' }], ...over });

beforeEach(() => {
  m.active.mockResolvedValue({ trades: [purchase()] });
  m.offer.mockReset().mockResolvedValue(offer());
});

describe('which Steam offer the extension may accept for the user', () => {
  it('the one OpnSkin expects, from the seller, with the item bought', async () => {
    expect(await purchaseDeliveredBy('777')).toMatchObject({ transactionId: 'tx1' });
  });
  it('never an offer OpnSkin does not expect, whatever the link says', async () => {
    expect(await purchaseDeliveredBy('888')).toBeNull();
    expect(m.offer).not.toHaveBeenCalled();
  });
  it.each([
    ['asks for an item in return', { items_to_give: [{ assetid: 'MINE' }] }],
    ['comes from someone else', { accountid_other: 2 }],
    ['holds another item', { items_to_receive: [{ assetid: 'B2' }] }],
    ['holds nothing', { items_to_receive: undefined }],
    ['is not open', { trade_offer_state: 3 }],
    ['is one the user sent', { is_our_offer: true }],
  ])('never an offer that %s', async (_why, over) => {
    m.offer.mockResolvedValue(offer(over));
    expect(await purchaseDeliveredBy('777')).toBeNull();
  });
  it.each([{ role: 'seller' }, { status: 'ACCEPTED' }, { expectedAssetId: null }, { otherSteamId: null }])('not for a trade with %o', async (over) => {
    m.active.mockResolvedValue({ trades: [purchase(over)] });
    expect(await purchaseDeliveredBy('777')).toBeNull();
  });
  it('a bundle needs every item in the offer', async () => {
    m.active.mockResolvedValue({ trades: [purchase(), purchase({ transactionId: 'tx2', expectedAssetId: 'A2' })] });
    expect(await purchaseDeliveredBy('777')).toBeNull();
    m.offer.mockResolvedValue(offer({ items_to_receive: [{ assetid: 'A1' }, { assetid: 'A2' }] }));
    expect(await purchaseDeliveredBy('777')).toMatchObject({ transactionId: 'tx1' });
  });
  it('an offer Steam does not know is not accepted', async () => {
    m.offer.mockResolvedValue(undefined);
    expect(await purchaseDeliveredBy('777')).toBeNull();
  });
});
