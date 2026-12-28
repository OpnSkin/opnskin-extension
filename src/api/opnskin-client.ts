import { errorMessage } from '../utils/errors';
import { SITE_URL } from '../config';
import type { Market } from '../markets/keys';
import { OpnskinTransaction, PendingAction, ReceiptItem } from '../utils/types';


let csrfToken: string | null = null;

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch(`${SITE_URL}/api/csrf-token`, {
    credentials: 'include',
  });
  if (!res.ok) throw new Error(`CSRF fetch failed: ${res.status}`);
  const data = await res.json();
  csrfToken = data.token;
  return csrfToken!;
}

export async function apiGet<T>(path: string): Promise<T> {
  const res = await fetch(`${SITE_URL}${path}`, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
  });
  if (res.status === 401) throw new Error('NOT_AUTHENTICATED');
  if (!res.ok) throw new Error(`GET ${path} failed: ${res.status}`);
  return res.json();
}

/**
 * The middleware's CSRF rejection, told apart from a route's own 403.
 *
 * Both are 403, and only the first is cured by a fresh token. Retrying every
 * 403 turned a route saying "this transaction is not yours" (a monitor entry
 * left over from another OpnSkin account) into an endless request loop that
 * also stalled every trade queued behind it.
 */
async function isCsrfRejection(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  const data = await res.clone().json().catch(() => null);
  return data?.error === 'Invalid CSRF token';
}

export async function apiPost<T>(path: string, body?: object, retried = false): Promise<T> {
  return apiSend<T>('POST', path, body, retried);
}

/** An API error that kept the server's `code` and body, for the panel's setup steps. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null, readonly data: any) {
    super(message);
  }
}

/** POST, PUT or DELETE with the CSRF token; errors keep the response's code. */
export async function apiSend<T>(
  method: 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: object,
  retried = false,
): Promise<T> {
  if (!csrfToken) await fetchCsrfToken();
  invalidateTransactions();

  const res = await fetch(`${SITE_URL}${path}`, {
    method,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken!,
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!retried && (await isCsrfRejection(res))) {
    csrfToken = null;
    await fetchCsrfToken();
    return apiSend(method, path, body, true);
  }
  if (res.status === 401) throw new Error('NOT_AUTHENTICATED');
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new ApiError(
      typeof data?.error === 'string' ? data.error : `${method} ${path} failed: ${res.status}`,
      res.status,
      typeof data?.code === 'string' ? data.code : null,
      data,
    );
  }
  return res.json();
}

/**
 * /api/transactions, shared. Every alarm tick used to ask for it five times
 * (isAuthenticated, then getTransactions, in two places, plus auto-delist),
 * and the panel again: one answer now serves every caller for a few seconds,
 * and callers that ask while it is in flight wait for the same request.
 * Any write (apiSend) drops it, so a caller never acts on a list older than
 * its own last action.
 */
const TX_TTL_MS = 8_000;
let txMemo: { at: number; value: OpnskinTransaction[] } | null = null;
let txInFlight: Promise<OpnskinTransaction[]> | null = null;

export function invalidateTransactions(): void {
  txMemo = null;
}

export async function getTransactions(): Promise<OpnskinTransaction[]> {
  if (txMemo && Date.now() - txMemo.at < TX_TTL_MS) return txMemo.value;
  if (txInFlight) return txInFlight;
  txInFlight = apiGet<{ transactions: OpnskinTransaction[] }>('/api/transactions')
    .then((data) => {
      txMemo = { at: Date.now(), value: data.transactions };
      return data.transactions;
    })
    .finally(() => {
      txInFlight = null;
    });
  return txInFlight;
}

export async function getPendingActions(): Promise<PendingAction[]> {
  return actionsFromTransactions(await getTransactions());
}

/** The trade assistant's actions, derived from a transactions list already fetched. */
export function actionsFromTransactions(transactions: OpnskinTransaction[]): PendingAction[] {
  const actions: PendingAction[] = [];

  for (const tx of transactions) {
    if (tx.status === 'ACCEPTED' && tx.isSeller) {
      actions.push({ transaction: tx, action: 'send_trade' });
    }

    if (tx.status === 'TRADE_SENT' && tx.isBuyer) {
      actions.push({ transaction: tx, action: 'accept_trade' });
    }

    // Backend flagged the trade for auto-cancel (T+2h buyer-inaction). Only
    // the seller can cancel the Steam offer they created. Listed last so the
    // background loop processes user-facing actions first.
    if (
      tx.status === 'TRADE_SENT' &&
      tx.isSeller &&
      tx.cancelRequestedAt &&
      tx.steamTradeOfferId
    ) {
      actions.push({ transaction: tx, action: 'cancel_trade' });
    }
  }

  return actions;
}

/**
 * Notify OpnSkin that the seller's extension has cancelled the Steam trade
 * for an auto-cancel-flagged transaction. Backend commits CANCELLED + Trustap
 * refund on receipt. Idempotent: re-sending after success is a no-op.
 */
export async function confirmTradeCancelled(
  transactionId: string,
): Promise<{ success: boolean; committed?: boolean; reason?: string }> {
  return apiPost(`/api/extension/confirm-trade-cancelled`, { transactionId });
}

export async function confirmSent(
  transactionId: string,
  steamTradeOfferId?: string
): Promise<{ success: boolean }> {
  return apiPost(`/api/transactions/${transactionId}/confirm-sent`, {
    ...(steamTradeOfferId && { steamTradeOfferId }),
  });
}

/**
 * Buyer-side recovery: report the seller's incoming Steam offer so the backend
 * can advance ACCEPTED → TRADE_SENT even if we lost the seller side.
 */
export async function detectIncomingTrade(params: {
  transactionId: string;
  tradeOfferId: string;
  partnerSteamId?: string;
  /** Asset ids moving seller → buyer in the offer. */
  itemAssetIds?: string[];
}): Promise<{ success: boolean; alreadySent?: boolean; error?: string }> {
  return apiPost(`/api/extension/detect-incoming-trade`, params);
}

export interface ActiveTrade {
  transactionId: string;
  status: string;
  role: 'buyer' | 'seller';
  phase: 'pending' | 'escrow';
  expectedAction:
    | 'seller-send'
    | 'seller-wait'
    | 'buyer-accept'
    | 'buyer-wait'
    | 'monitor-escrow'
    | 'verify-item';
  expectedAssetId: string | null;
  itemName: string | null;
  tradeOfferId: string | null;
  steamTradeId: string | null;
  newAssetId: string | null;
  itemClassId: string | null;
  itemInstanceId: string | null;
  otherSteamId: string | null;
  escrowUntil: string | null;
}

/** Server-authoritative list of trades this user must still monitor. */
export async function fetchActiveTrades(): Promise<{ trades: ActiveTrade[]; steamId?: string | null }> {
  return apiGet(`/api/extension/active-trades`);
}

export async function confirmReceipt(
  transactionId: string,
  data?: { tradeid?: string; receiptItems?: ReceiptItem[] }
): Promise<{ success: boolean }> {
  return apiPost(`/api/transactions/${transactionId}/confirm-receipt`, data);
}

export async function reportRollback(
  transactionId: string,
  reason?: string
): Promise<{ success: boolean }> {
  return apiPost(`/api/transactions/${transactionId}/report-rollback`, {
    ...(reason && { reason }),
  });
}

// checkTradeStatus / TradeStatus removed in 2026-05-24 cleanup. The endpoint
// it hit (/api/transactions/:id/trade-status) used the seller's Steam API key
// which we no longer collect. Trade state is monitored via Steam Mobile
// access_token in steam/trade-monitor.ts instead.

export async function notifyTradeStatus(
  tradeOfferId: string,
  state: number,
  /** Steam's tradeid for an accepted offer: the server's trade-history anchor. */
  tradeId?: string,
): Promise<{ success: boolean; message?: string }> {
  return apiPost(`/api/extension/trade-status`, {
    tradeOfferId,
    state,
    ...(tradeId ? { tradeId } : {}),
  });
}

export async function notifyInventory(
  inventoryPayload: object,
  retried = false,
): Promise<{
  success: boolean;
  itemsCount?: number;
  error?: string;
  /** Cache write skipped — existing DB cache is still valid (< 20 min). */
  cooldownSkipped?: boolean;
  retryAfterSec?: number;
}> {
  if (!csrfToken) await fetchCsrfToken();

  const res = await fetch(`${SITE_URL}/api/extension/inventory`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken!,
    },
    body: JSON.stringify(inventoryPayload),
  });

  // Before this check, a 403 STEAM_ACCOUNT_MISMATCH was retried forever and
  // the mismatch branch below was never reached.
  if (!retried && (await isCsrfRejection(res))) {
    csrfToken = null;
    await fetchCsrfToken();
    return notifyInventory(inventoryPayload, true);
  }

  const data = await res.json().catch(() => ({}));

  if (res.status === 429 && data.code === 'SYNC_COOLDOWN') {
    return {
      success: true,
      cooldownSkipped: true,
      retryAfterSec: data.retryAfterSec,
    };
  }

  if (res.status === 403 && data.code === 'STEAM_ACCOUNT_MISMATCH') {
    throw new Error(
      `Steam account mismatch: OpnSkin expects ${data.expectedSteamId}, browser Steam is ${data.receivedSteamId}.`
    );
  }

  if (res.status === 401) throw new Error('NOT_AUTHENTICATED');
  if (!res.ok) {
    throw new Error(
      typeof data.error === 'string' ? data.error : `POST /api/extension/inventory failed: ${res.status}`
    );
  }

  return data;
}

export async function isAuthenticated(): Promise<boolean> {
  try {
    // The shared list: a signed-out session fails it with NOT_AUTHENTICATED.
    await getTransactions();
    return true;
  } catch (e) {
    if (errorMessage(e) === 'NOT_AUTHENTICATED') return false;
    throw e;
  }
}

/**
 * Steam ID linked to the current OpnSkin session (not the browser Steam login).
 * It does not change between ticks: kept 5 minutes instead of a /users/me per caller.
 */
let steamIdMemo: { at: number; value: string | null } | null = null;
export async function getOpnSkinSteamId(): Promise<string | null> {
  if (steamIdMemo && Date.now() - steamIdMemo.at < 5 * 60_000) return steamIdMemo.value;
  const data = await apiGet<{ loggedIn?: boolean; user?: { steamId?: string | null } }>(
    '/api/users/me'
  );
  const value = data.loggedIn && data.user?.steamId ? data.user.steamId : null;
  steamIdMemo = { at: Date.now(), value };
  return value;
}

export interface MeResponse {
  loggedIn: boolean;
  user?: {
    id?: string;
    steamId?: string | null;
    name?: string | null;
    avatar?: string | null;
    tradeUrl?: string | null;
    email?: string | null;
    emailVerified?: boolean;
    currentSellingTier?: string;
  };
}

/** Current OpnSkin session, used by the popup. One request, no side effects. */
export async function getMe(): Promise<MeResponse> {
  return apiGet<MeResponse>('/api/users/me');
}


// ── Side panel: selling from the extension ─────────────────────────────────

export interface SellItem {
  /** Steam assetid: the listing's itemId. */
  id: string;
  name: string;
  icon: string;
  marketPrice?: number;
  cashPrice?: number | null;
  priceRealMedian?: number | null;
  float?: number;
  rarityCode?: string;
}

export interface SellInventory {
  success: boolean;
  items: SellItem[];
  syncedAt: string | null;
  needsSync: boolean;
}

/** The synced inventory as the sell page sees it (EUR). Sync it first with SELL_SYNC_INVENTORY. */
export async function getSellInventory(appid = '730'): Promise<SellInventory> {
  return apiGet(`/api/inventory/sell?appid=${encodeURIComponent(appid)}&currency=EUR`);
}

/** The price the sell page starts from: lowest third-party, then real median, then Steam. */
export function referencePrice(item: SellItem): number | null {
  const p = item.cashPrice ?? item.priceRealMedian ?? item.marketPrice ?? null;
  return typeof p === 'number' && p > 0 ? p : null;
}

/** The sell page's own bound: at least 0.01, at most 50x the market price. */
export function priceError(price: number, market: number | null): string | null {
  if (!Number.isFinite(price) || price < 0.01) return 'min';
  const max = market && market > 0 ? market * 50 : 100000;
  return price > max ? 'max' : null;
}

export interface NewListing {
  itemId: string;
  itemName: string;
  itemImage: string;
  rarityCode?: string | null;
  game: 'cs2' | 'dota2' | 'rust' | 'tf2';
  price: number;
  followPriceTrend?: boolean;
  allowBargain?: boolean;
}

export interface ListingResult {
  itemId: string;
  success: boolean;
  offerId?: string;
  error?: string;
}

/**
 * Same request as the sell page's "Sell all". A missing trade link, email or
 * payout country comes back as an ApiError whose code names the setup step.
 */
export async function createListings(items: NewListing[]): Promise<{ results: ListingResult[]; created: number }> {
  return apiSend('POST', '/api/offers/bulk', { items, via: 'extension' });
}

/**
 * The side panel opened, signed in: OpnSkin counts the account as using the
 * extension (and its version). At most once an hour on the server's side.
 */
export async function pingExtension(version: string): Promise<void> {
  await apiSend('POST', '/api/extension/ping', { version });
}

/** A cross-listing fact for OpnSkin's stats: never a key, never a price. */
export interface CrossEventOut {
  at: number;
  assetId: string;
  venue: 'opnskin' | Market;
  action: 'listed' | 'delisted' | 'failed';
  soldOn?: 'opnskin' | Market | 'steam';
}
export async function sendCrossEvents(events: CrossEventOut[]): Promise<void> {
  if (events.length) await apiSend('POST', '/api/extension/crosslist-events', { events: events.slice(0, 200) });
}

export interface MyListing {
  id: string;
  itemId: string;
  itemName: string;
  itemImage: string | null;
  price: number;
  game: string;
  status: string;
  createdAt: string;
}

export async function getMyListings(): Promise<MyListing[]> {
  const data = await apiGet<{ offers: MyListing[] }>('/api/offers/mine/ids');
  return data.offers ?? [];
}

/** Takes a listing off the marketplace (the site archives it). */
export async function delistOffer(offerId: string): Promise<{ success?: boolean }> {
  return apiSend('DELETE', `/api/offers/${encodeURIComponent(offerId)}`);
}

export async function updateProfile(patch: { tradeUrl?: string; email?: string }): Promise<unknown> {
  return apiSend('PUT', '/api/users/me', patch);
}

export async function setPayoutCountry(country: string): Promise<unknown> {
  return apiSend('POST', '/api/user/payout-country', { country });
}

export { SITE_URL as OPNSKIN_BASE_URL };

/**
 * Signs out of OpnSkin in this browser: the site revokes the session and
 * clears its cookies (the same session as opnskin.com, so the site is signed
 * out too). Steam is not touched.
 */
export async function logout(): Promise<void> {
  const res = await fetch(`${SITE_URL}/api/logout`, { method: 'POST', credentials: 'include' });
  if (!res.ok) throw new Error(`logout ${res.status}`);
  csrfToken = null;
  invalidateTransactions();
}

export interface FeePreview {
  /** Seller fee in percent (2 = 2 %), founder half rate included. */
  currentFeeRate: number;
  isFounder: boolean;
  freeWindow: { enabled: boolean; remaining: number; total: number; feeFree: boolean } | null;
}

export async function getFeePreview(): Promise<FeePreview> {
  return apiGet('/api/user/fee-preview');
}


// ── Side panel: following and moving trades ───────────────────────────────

/** Accept or refuse a sale, the bundle's route when the sale is part of one (as the site does). */
export async function answerSale(tx: OpnskinTransaction, answer: 'accept-handshake' | 'refuse'): Promise<unknown> {
  const path = tx.tradeGroupId
    ? `/api/trade-groups/${encodeURIComponent(tx.tradeGroupId)}/${answer}`
    : `/api/transactions/${encodeURIComponent(tx.id)}/${answer}`;
  return apiSend('POST', path);
}

/** Same as the site's. */
const STEAM_CONTEXTS: Record<string, { appId: number; contextId: number }> = {
  cs2: { appId: 730, contextId: 2 },
  csgo: { appId: 730, contextId: 2 },
  dota2: { appId: 570, contextId: 2 },
  rust: { appId: 252490, contextId: 2 },
  tf2: { appId: 440, contextId: 2 },
};

/**
 * The Steam "new trade offer" URL the seller opens to send, with the params the
 * trade assistant reads to fill the offer. Mirrors the site's TransactionCard
 * (one item) and TradeGroupCard (a bundle: every item still ACCEPTED in one
 * offer). Null when the buyer has no usable trade link.
 */
export function sendTradeUrl(tx: OpnskinTransaction, all: OpnskinTransaction[]): string | null {
  const tradeUrl = tx.buyer?.tradeUrl;
  if (!tradeUrl) return null;
  let url: URL;
  try {
    url = new URL(tradeUrl);
  } catch {
    return null;
  }
  const game = STEAM_CONTEXTS[(tx.offer?.item?.game ?? '').toLowerCase()] ?? STEAM_CONTEXTS.cs2;
  if (tx.tradeGroupId) {
    const toSend = all.filter((t) => t.tradeGroupId === tx.tradeGroupId && t.status === 'ACCEPTED');
    const assetIds = toSend.map((t) => t.offer?.itemId).filter((id): id is string => !!id);
    if (toSend.length === 0 || assetIds.length !== toSend.length) return null;
    url.searchParams.set('opnskin_group', tx.tradeGroupId);
    url.searchParams.set('opnskin_tx', toSend[0].id);
    url.searchParams.set('opnskin_item', `${toSend.length} items (OpnSkin bundle)`);
    url.searchParams.set('opnskin_assetids', assetIds.join(','));
  } else {
    url.searchParams.set('opnskin_tx', tx.id);
    url.searchParams.set('opnskin_item', tx.offer?.item?.name || '');
    if (tx.offer?.itemId) url.searchParams.set('opnskin_assetid', tx.offer.itemId);
    if (tx.itemClassId) url.searchParams.set('opnskin_classid', tx.itemClassId);
    if (tx.itemInstanceId) url.searchParams.set('opnskin_instanceid', tx.itemInstanceId);
    if (tx.itemFloat) url.searchParams.set('opnskin_float', String(tx.itemFloat));
  }
  url.searchParams.set('opnskin_appid', String(game.appId));
  url.searchParams.set('opnskin_contextid', String(game.contextId));
  return url.toString();
}

/** The Steam offer the buyer accepts (or their offers list while its id is unknown). */
export function acceptTradeUrl(tx: OpnskinTransaction): string {
  if (!tx.steamTradeOfferId) return 'https://steamcommunity.com/my/tradeoffers/';
  const param = tx.tradeGroupId ? `opnskin_group=${encodeURIComponent(tx.tradeGroupId)}` : `opnskin_tx=${encodeURIComponent(tx.id)}`;
  return `https://steamcommunity.com/tradeoffer/${tx.steamTradeOfferId}/?${param}`;
}

export async function updateOfferPrice(offerId: string, price: number): Promise<unknown> {
  return apiSend('PUT', `/api/offers/${encodeURIComponent(offerId)}/price`, { price: Math.round(price * 100) / 100 });
}

// ── Side panel: balance (read only) and buyer demand ──────────────────────

export interface WalletOverview {
  /** OPN points. */
  opnBalance: number;
  /** Present on the balance (Stripe) rail only. */
  cashBalance?: number;
  withdrawableBalance?: number;
  escrowBalance?: number;
}

/**
 * The balance, as the site's wallet page reads it. Display only: the panel
 * never calls a route that moves money (no deposit, no withdrawal).
 */
export async function getWalletOverview(): Promise<WalletOverview> {
  return apiGet('/api/wallet/overview');
}

/** The best standing buy order that would take this exact item, if any (balance-rail accounts only). */
export async function getBestBid(
  game: string,
  itemName: string,
  float?: number | null,
): Promise<{ price: number; quantity: number } | null> {
  const params = new URLSearchParams({ game, itemName });
  if (typeof float === 'number') params.set('float', String(float));
  const data = await apiGet<{ best: { price: number; quantity: number } | null }>(`/api/buy-orders/best?${params.toString()}`);
  return data.best ?? null;
}
