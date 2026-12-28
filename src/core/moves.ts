/**
 * What came into and left the inventory, as the server lists it, and the amounts shown for it. Pure.
 */
import type { Market } from '../markets/keys';
import type { RememberedSale } from '../markets/market-memory';

export type MoveKind = 'gift' | 'loan' | 'own';

export interface MoveSide {
  items: Array<{ name: string; count: number; price: number; image: string | null }>;
  count: number;
  value: number;
}

export interface MoveNote {
  kind: MoveKind | null;
  /** EUR cents. A trade: cash received (+) or given (−) on top of the items. */
  amountCents: number | null;
}

export interface InventoryMove {
  key: string;
  at: number;
  exact: boolean;
  /** 'reversed': a trade undone, the items are back (reversed-trades.ts). */
  type: 'sale' | 'buy' | 'trade' | 'opened' | 'reversed';
  out: MoveSide;
  in: MoveSide;
  opnskin: number | null;
  note: MoveNote | null;
  /** Sold on another site, as this browser saw it; the price in EUR when known. */
  market?: { id: Market; price: number | null };
}

/** What the inventory gained (+) or lost (−), EUR. */
export const worth = (m: InventoryMove) => (m.type === 'reversed' ? 0 : m.in.value - m.out.value);

/** The price is known: settled on OpnSkin, seen on another site, or typed by the user. */
export const knownPrice = (m: InventoryMove): number | null =>
  m.type === 'trade' || m.type === 'opened' || m.type === 'reversed' ? null : m.opnskin ?? (m.note?.amountCents != null ? m.note.amountCents / 100 : m.market?.price ?? null);

/** What it brought (+) or cost (−); null when it is no deal: a gift, a loan, their other account, an opened case, a reversed trade. */
export function moveAmount(m: InventoryMove): { eur: number; estimate: boolean } | null {
  if (m.note?.kind || m.type === 'opened' || m.type === 'reversed') return null;
  if (m.type === 'trade') return { eur: worth(m) + (m.note?.amountCents ?? 0) / 100, estimate: true };
  const known = knownPrice(m);
  return m.type === 'sale' ? { eur: known ?? m.out.value, estimate: known === null } : { eur: -(known ?? m.in.value), estimate: known === null };
}

const DAY_MS = 86_400_000;

/** Names the site for the sales this browser saw there: up to four days before the item left. Each is used once. */
export function withMarketSales(moves: InventoryMove[], sales: RememberedSale[], usdPerEur: number | null): InventoryMove[] {
  const left = [...sales];
  return moves.map((m) => {
    if (m.type !== 'sale' || m.opnskin !== null || m.out.count !== 1) return m;
    const i = left.findIndex((s) => s.name === m.out.items[0]?.name && s.at >= m.at - 4 * DAY_MS && s.at <= m.at + DAY_MS);
    if (i < 0) return m;
    const [sale] = left.splice(i, 1);
    return { ...m, market: { id: sale.market, price: sale.priceCents && usdPerEur ? sale.priceCents / 100 / usdPerEur : null } };
  });
}
