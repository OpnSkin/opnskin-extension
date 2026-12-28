import { afterEach, describe, expect, it, vi } from 'vitest';
import { historyMissing, markHistoryEnded, type SeriesView } from '../src/core/value-sync';

const DAY = 86_400_000;
const store: Record<string, unknown> = {};
const view = { historyFrom: Date.now() - 90 * DAY, historyTo: Date.now() } as SeriesView;
const stub = () => vi.stubGlobal('chrome', { storage: { local: { get: async (k: string) => ({ [k]: store[k] }), set: async (o: object) => void Object.assign(store, o) } } });
afterEach(() => vi.unstubAllGlobals());

describe('historyMissing', () => {
  it('reads the 90 days again once when an older reader had read them', async () => {
    stub();
    store.opnskin_value_hist_state = { 1: { ended: true } };
    const [first, ...rest] = await historyMissing('1', view, 730);
    expect([first.cursor, rest]).toEqual([null, []]);
    expect(Date.now() - first.until).toBeGreaterThan(89 * DAY);
    await markHistoryEnded('1', 730);
    expect(await historyMissing('1', view, 730)).toEqual([]);
  });
});
