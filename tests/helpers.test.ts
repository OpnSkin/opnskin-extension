/** Pure helpers of the extension: wear, Steam trade-block messages, auto-delist. */
vi.mock('../src/utils/sentry', () => ({ captureError: vi.fn() }));
import { wearFromFloat, formatFloat } from '../src/core/wear';
import { classifyMessage } from '../src/steam/trade-eligibility';
import { listingsLeaving } from '../src/core/auto-delist';
import { parseSteamDate, chooseOffset } from '../src/core/inventory-history-parse';

describe('wear', () => {
  it.each([[0.01, 'FN'], [0.07, 'FN'], [0.1, 'MW'], [0.2, 'FT'], [0.4, 'WW'], [0.9, 'BS']])('%f is %s', (f, w) => expect(wearFromFloat(f as number)).toBe(w));
  it('formats a float', () => expect(formatFloat(0.123456789)).toMatch(/^0\.12/));
});

describe('Steam trade-block messages (No Steam Guard, no trade)', () => {
  it('own trade hold', () => expect(classifyMessage('You have a trade hold because your Steam Guard Mobile Authenticator is not enabled')).toEqual({ blocker: 'self', reason: 'STEAM_GUARD' }));
  it('partner banned', () => expect(classifyMessage('You cannot trade with this user because they have a trade ban')).toMatchObject({ blocker: 'partner', reason: 'TRADE_BAN' }));
  it('new device', () => expect(classifyMessage('You logged in from a new device').reason).toBe('NEW_DEVICE'));
  it('unknown wording', () => expect(classifyMessage('Something went wrong').reason).toBe('UNKNOWN'));
});

describe('auto-delist: listings whose item leaves in a non-OpnSkin offer', () => {
  const listing = { id: 'L1', itemId: 'A1', status: 'AVAILABLE' } as any;
  const offer = (id: string, state: number) => ({ tradeofferid: id, trade_offer_state: state, items_to_give: [{ assetid: 'A1' }], items_to_receive: [] }) as any;
  it('an accepted outside offer giving the item delists it', () => {
    expect(listingsLeaving([listing], [offer('X', 3)], [], new Set())).toHaveLength(1);
  });
  it('an OpnSkin offer for that item does not', () => {
    expect(listingsLeaving([listing], [offer('O', 3)], [], new Set(['O']))).toHaveLength(0);
  });
  it('a declined outside offer does not', () => {
    expect(listingsLeaving([listing], [offer('X', 7)], [], new Set())).toHaveLength(0);
  });
});

describe('inventory history dates', () => {
  it('parses a Steam date', () => expect(parseSteamDate('13 Dec, 2026', '4:05pm')).not.toBeNull());
  it('falls back to the cookie offset with no calibration', () => expect(typeof chooseOffset([], 3600)).toBe('number'));
});
