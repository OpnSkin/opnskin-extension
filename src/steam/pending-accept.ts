/**
 * Buyer-side acceptances in flight, keyed by Steam offer id.
 *
 * Opening an offer to accept it records which transaction it pays for; the
 * receipt page Steam shows afterwards then reports the receipt for that
 * transaction. This used to be ONE slot: a buyer with two offers open in two
 * tabs overwrote the first with the second, and accepting the first confirmed
 * the second transaction with the first one's items. One entry per offer, and
 * the receipt is matched through the tradeid Steam returns on acceptance.
 *
 * chrome.storage.session is only readable from the service worker (content
 * scripts are not trusted contexts unless setAccessLevel says so), so every
 * read and write goes through the background.
 */

const PENDING_KEY = 'opnskin_pending_accepts';
const TRADE_DATA_KEY = 'opnskin_accept_trade_data';
/** An acceptance nobody finished within this long is abandoned. */
const TTL_MS = 2 * 60 * 60 * 1000;

export interface PendingAccept {
  transactionId: string;
  tradeOfferId: string;
  itemName?: string;
  storedAt: number;
}

type ByOffer = Record<string, PendingAccept>;
/** tradeid → tradeofferid, from Steam's response to the accept request. */
type ByTradeId = Record<string, { tradeOfferId: string; storedAt: number }>;

async function read<T extends Record<string, { storedAt: number }>>(key: string): Promise<T> {
  const stored = (await chrome.storage.session.get(key))[key] as T | undefined;
  const now = Date.now();
  return Object.fromEntries(Object.entries(stored ?? {}).filter(([, v]) => now - v.storedAt < TTL_MS)) as T;
}

export async function storePendingAccept(entry: Omit<PendingAccept, 'storedAt'>): Promise<void> {
  const all = await read<ByOffer>(PENDING_KEY);
  all[entry.tradeOfferId] = { ...entry, storedAt: Date.now() };
  await chrome.storage.session.set({ [PENDING_KEY]: all });
}

export async function getPendingAccept(tradeOfferId: string): Promise<PendingAccept | null> {
  return (await read<ByOffer>(PENDING_KEY))[tradeOfferId] ?? null;
}

export async function storeAcceptedTradeId(tradeId: string, tradeOfferId: string): Promise<void> {
  const all = await read<ByTradeId>(TRADE_DATA_KEY);
  all[tradeId] = { tradeOfferId, storedAt: Date.now() };
  await chrome.storage.session.set({ [TRADE_DATA_KEY]: all });
}

/**
 * The acceptance a receipt page belongs to, removed so it is reported once.
 * Null when the tradeid was never seen being accepted here: the receipt is
 * then not ours to report, and the background monitor covers the trade.
 */
export async function takePendingAcceptForTrade(tradeId: string): Promise<PendingAccept | null> {
  const trades = await read<ByTradeId>(TRADE_DATA_KEY);
  const offerId = trades[tradeId]?.tradeOfferId;
  if (!offerId) return null;

  const pending = await read<ByOffer>(PENDING_KEY);
  const entry = pending[offerId] ?? null;
  delete pending[offerId];
  delete trades[tradeId];
  await chrome.storage.session.set({ [PENDING_KEY]: pending, [TRADE_DATA_KEY]: trades });
  return entry;
}
