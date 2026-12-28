/**
 * Trade History verification via Steam Web API (IEconService/GetTradeHistory).
 *
 * This is the definitive proof that items physically moved between inventories.
 * Unlike GetTradeOffers (which only shows offer state), GetTradeHistory shows
 * the actual item transfers with new_assetid values.
 *
 * Key signals (ETradeStatus, source: node-steam-tradeoffer-manager/resources/ETradeStatus.js):
 *   - status 3 (Complete): items transferred successfully
 *   - status 4 (Failed): trade failed — ambiguous, needs admin review
 *   - status 5/6/7 (SupportRollback variants): Valve Support reversed the trade
 *   - status 8 (RollbackFailed): rollback attempt failed — ambiguous, needs admin review
 *   - status 9 (RollbackAbandoned): rollback abandoned — ambiguous, needs admin review
 *   - status 11 (EscrowRollback): reversed during the escrow hold period
 */

import { errorMessage } from '../utils/errors';
import { checkAccountAfterReversal } from './trade-eligibility';
import type { ReversedTrade } from '../core/reversed-trades';
import { getAccessToken, clearAccessToken } from './access-token';
import { captureError } from '../utils/sentry';

// Steam ETradeStatus (from GetTradeHistory — NOT the same as TradeOfferState)
// Source: node-steam-tradeoffer-manager/resources/ETradeStatus.js
export enum SteamTradeStatus {
  Init = 0,
  PreCommitted = 1,
  Committed = 2,
  Complete = 3,                    // KEY: trade completed, items transferred
  Failed = 4,                     // Ambiguous — items may or may not have moved
  PartialSupportRollback = 5,     // Valve partial rollback (items returned)
  FullSupportRollback = 6,        // KEY: Valve fully reversed the trade
  SupportRollbackSelective = 7,   // Selective rollback
  RollbackFailed = 8,             // Ambiguous — rollback attempt failed, unclear state
  RollbackAbandoned = 9,          // Ambiguous — rollback abandoned, unclear state
  InEscrow = 10,
  EscrowRollback = 11,            // KEY: escrow period rollback
  // Undocumented: a trade reversed through Steam's 7-day trade protection
  // (the seller's "reverse trade" button). CSFloat detects the same value
  // (csfloat/extension src/lib/alarms/rollback.ts).
  TradeProtectionRollback = 12,
}

// Hard rollback — buyer has lost the item, refund path.
// status 8 (RollbackFailed) is NOT here: an unsuccessful rollback likely means
// the items are still with the buyer → treating it as rollback would let buyers
// keep the item AND get a refund (scam path). It goes to ambiguous instead.
const HARD_ROLLBACK_STATUSES: SteamTradeStatus[] = [
  SteamTradeStatus.PartialSupportRollback,
  SteamTradeStatus.FullSupportRollback,
  SteamTradeStatus.SupportRollbackSelective,
  SteamTradeStatus.EscrowRollback,
  SteamTradeStatus.TradeProtectionRollback,
];

// Ambiguous statuses — always admin review, never auto-decide.
const AMBIGUOUS_STATUSES: SteamTradeStatus[] = [
  SteamTradeStatus.Failed,
  SteamTradeStatus.RollbackFailed,
  SteamTradeStatus.RollbackAbandoned,
];

export interface SteamTradeHistoryAsset {
  appid: number;
  contextid: string;
  assetid: string;
  new_assetid: string;
  new_contextid: string;
  classid: string;
  instanceid: string;
  amount: string;
}

export interface SteamTradeHistoryEntry {
  tradeid: string;
  steamid_other: string;
  time_init: number;
  status: number;
  assets_given: SteamTradeHistoryAsset[];
  assets_received: SteamTradeHistoryAsset[];
  rollback_trade?: string;
}

interface SteamTradeHistoryResponse {
  response: {
    total_trades?: number;
    more?: boolean;
    trades?: SteamTradeHistoryEntry[];
  };
}

export interface EscrowTradeInfo {
  transactionId: string;
  tradeOfferId: string;
  /**
   * Steam tradeid — the unique anchor. Captured from GetTradeOffers when the
   * offer is accepted (`offer.tradeid`). Matching trade history by anything
   * else (classid/instanceid/partner) can hit a different trade of the same
   * item type and produce false bait-and-switch flags.
   */
  steamTradeId?: string;
  /** Offer.itemId — the asset pinned at listing time (pre-transfer id). */
  expectedAssetId?: string;
  newAssetId?: string;
  itemClassId?: string;
  itemInstanceId?: string;
  role: 'buyer' | 'seller';
  otherSteamId?: string; // SteamID of the other party (buyer if seller, seller if buyer)
}

/**
 * Fetch trade history from Steam API using user's JWT.
 */
async function fetchTradeHistory(maxTrades: number = 100): Promise<SteamTradeHistoryEntry[]> {
  const accessToken = await getAccessToken();

  const url =
    `https://api.steampowered.com/IEconService/GetTradeHistory/v1/` +
    `?access_token=${accessToken.token}` +
    `&max_trades=${maxTrades}` +
    `&get_descriptions=false` +
    `&include_total=false` +
    `&navigating_back=false`;

  const resp = await fetch(url);

  if (resp.status === 401) {
    console.warn('[OPNSKIN] Trade History: 401, clearing token');
    await clearAccessToken({ refusedBySteam: true });
    throw new Error('Steam API 401, token expired');
  }

  if (!resp.ok) {
    throw new Error(`Steam TradeHistory HTTP ${resp.status}`);
  }

  const data: SteamTradeHistoryResponse = await resp.json();
  return data?.response?.trades || [];
}

const PAGE = 100;
const MAX_PAGES = 10;

/** The user's trades since `since` (ms) that were reversed, by item name. No trade partner is kept. */
export async function fetchReversedTrades(since: number): Promise<ReversedTrade[]> {
  const accessToken = await getAccessToken();
  const out: ReversedTrade[] = [];
  let after: { time: number; id: string } | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({ access_token: accessToken.token, max_trades: String(PAGE), get_descriptions: 'true', language: 'en', include_failed: 'true' });
    if (after) {
      q.set('start_after_time', String(after.time));
      q.set('start_after_tradeid', after.id);
    }
    const resp = await fetch(`https://api.steampowered.com/IEconService/GetTradeHistory/v1/?${q}`);
    if (!resp.ok) throw new Error(`Steam TradeHistory HTTP ${resp.status}`);
    const data = (await resp.json()) as { response?: { more?: boolean; trades?: SteamTradeHistoryEntry[]; descriptions?: Array<{ appid: number; classid: string; instanceid: string; market_hash_name?: string }> } };
    const trades = data.response?.trades ?? [];
    const names = new Map((data.response?.descriptions ?? []).map((d) => [`${d.appid}_${d.classid}_${d.instanceid}`, d.market_hash_name]));
    for (const t of trades) {
      if (!HARD_ROLLBACK_STATUSES.includes(t.status) || t.time_init * 1000 < since) continue;
      const side = (assets: SteamTradeHistoryAsset[] | undefined, appId: number) =>
        (assets ?? []).filter((a) => a.appid === appId).flatMap((a) => {
          const name = names.get(`${a.appid}_${a.classid}_${a.instanceid}`);
          return name ? Array<string>(Math.max(1, Number(a.amount) || 1)).fill(name) : [];
        });
      for (const appId of new Set([...(t.assets_given ?? []), ...(t.assets_received ?? [])].map((a) => a.appid))) {
        const [given, received] = [side(t.assets_given, appId), side(t.assets_received, appId)];
        if (given.length || received.length) out.push({ at: t.time_init * 1000, appId, given, received });
      }
    }
    const last = trades[trades.length - 1];
    if (!last || !data.response?.more || last.time_init * 1000 < since) break;
    after = { time: last.time_init, id: last.tradeid };
  }
  return out;
}

/**
 * The pinned item physically moved in this trade: its pre-transfer assetid
 * (Offer.itemId) is among the transferred assets. Legacy fallback: match on
 * the previously captured assetid when the listing has no pinned itemId.
 * This is the only condition allowed to drive auto-release (verified=true).
 */
function pinnedItemTransferred(escrowTx: EscrowTradeInfo, assets: SteamTradeHistoryAsset[]): boolean {
  if (escrowTx.expectedAssetId) {
    return assets.some(a => a.assetid === escrowTx.expectedAssetId);
  }
  return !!escrowTx.newAssetId && assets.some(a =>
    a.new_assetid === escrowTx.newAssetId || a.assetid === escrowTx.newAssetId
  );
}

/**
 * Pick this transaction's asset inside OUR trade (bulk trades carry several
 * transactions' items in a single Steam trade).
 */
function assetForTransaction(escrowTx: EscrowTradeInfo, assets: SteamTradeHistoryAsset[]): SteamTradeHistoryAsset | undefined {
  return (
    assets.find(a => escrowTx.expectedAssetId && a.assetid === escrowTx.expectedAssetId) ??
    assets.find(a => escrowTx.newAssetId && (a.new_assetid === escrowTx.newAssetId || a.assetid === escrowTx.newAssetId)) ??
    assets.find(a =>
      escrowTx.itemClassId && escrowTx.itemInstanceId &&
      a.classid === escrowTx.itemClassId && a.instanceid === escrowTx.itemInstanceId
    ) ??
    assets[0]
  );
}

/**
 * Check trade history against active OpnSkin escrow transactions.
 *
 * Each escrow transaction is matched to its trade history entry by the exact
 * Steam `tradeid` (resolved from the tracked trade offer) — never by item
 * class or partner, which can hit a different trade of the same item type.
 * A transaction without a resolved tradeid is skipped until the monitor
 * resolves it from GetTradeOffers.
 *
 * Called every 3 minutes by the background alarm.
 */
export async function checkTradeHistory(escrowTrades: EscrowTradeInfo[]): Promise<void> {
  const anchored = escrowTrades.filter(t => t.steamTradeId);
  if (!anchored.length) return;

  let trades: SteamTradeHistoryEntry[];
  try {
    trades = await fetchTradeHistory(250);
  } catch (err) {
    console.error('[OPNSKIN] Failed to fetch trade history:', errorMessage(err));
    captureError(err, { context: 'checkTradeHistory' });
    return;
  }

  if (!trades.length) return;

  console.log(`[OPNSKIN] Trade History: ${trades.length} trades fetched, checking against ${anchored.length}/${escrowTrades.length} anchored escrow tx`);

  const byTradeId = new Map(trades.map(t => [t.tradeid, t]));

  for (const escrowTx of anchored) {
    const steamTrade = byTradeId.get(escrowTx.steamTradeId!);
    if (!steamTrade) {
      console.log(`[OPNSKIN] Trade History: tradeid=${escrowTx.steamTradeId} for tx ${escrowTx.transactionId} not in history window yet`);
      continue;
    }

    // Buyer received items, seller gave items
    const relevantAssets = escrowTx.role === 'buyer'
      ? steamTrade.assets_received || []
      : steamTrade.assets_given || [];

    // ── HARD ROLLBACK: items have been returned, refund path ──
    if (HARD_ROLLBACK_STATUSES.includes(steamTrade.status)) {
      console.warn(`[OPNSKIN] ROLLBACK detected for tx ${escrowTx.transactionId} (tradeid=${steamTrade.tradeid}, status=${steamTrade.status}, rollback_trade=${steamTrade.rollback_trade})`);
      try {
        await reportTradeReversal(escrowTx.transactionId, {
          reason: `trade_history_rollback_status_${steamTrade.status}`,
          steamTradeId: steamTrade.tradeid,
          rollbackTradeId: steamTrade.rollback_trade,
        });
        await checkAccountAfterReversal(steamTrade.tradeid);
      } catch (err) {
        console.error('[OPNSKIN] Failed to report reversal:', err);
        captureError(err, { context: 'reportTradeReversal', transactionId: escrowTx.transactionId });
      }
      continue;
    }

    // ── AMBIGUOUS: report so backend routes to admin review ──
    if (AMBIGUOUS_STATUSES.includes(steamTrade.status)) {
      console.warn(`[OPNSKIN] Ambiguous Steam status for tx ${escrowTx.transactionId} (tradeid=${steamTrade.tradeid}, status=${steamTrade.status})`);
      try {
        await reportTradeReversal(escrowTx.transactionId, {
          reason: `trade_history_ambiguous_status_${steamTrade.status}`,
          steamTradeId: steamTrade.tradeid,
          rollbackTradeId: steamTrade.rollback_trade,
        });
      } catch (err) {
        console.error('[OPNSKIN] Failed to report ambiguous status:', err);
        captureError(err, { context: 'reportAmbiguous', transactionId: escrowTx.transactionId });
      }
      continue;
    }

    // ── COMPLETE (status 3) ──
    // The trade is ours by construction (tradeid anchor). verified=true only
    // when the pinned asset actually moved — a wrong copy keeps verified=false
    // and the backend's originalAssetIds check routes it to admin review.
    if (steamTrade.status === SteamTradeStatus.Complete) {
      const verified = pinnedItemTransferred(escrowTx, relevantAssets);
      const definitiveNewAssetId = assetForTransaction(escrowTx, relevantAssets)?.new_assetid;

      // Report the ORIGINAL assetIds (pre-transfer) the seller gave or
      // the buyer received. The backend compares these against Offer.itemId
      // to detect bait-and-switch — if the seller sent a different physical
      // item from the same class, none of these will equal Offer.itemId.
      const originalAssetIds = relevantAssets
        .map((a) => a.assetid)
        .filter((s): s is string => !!s);

      console.log(`[OPNSKIN] Trade History COMPLETE for tx ${escrowTx.transactionId} (tradeid=${steamTrade.tradeid}, newAssetId=${definitiveNewAssetId}, verified=${verified}, originalAssetIds=${JSON.stringify(originalAssetIds)})`);
      try {
        await reportTradeHistoryComplete(escrowTx.transactionId, {
          steamTradeId: steamTrade.tradeid,
          newAssetId: definitiveNewAssetId,
          status: steamTrade.status,
          verified,
          originalAssetIds,
        });
      } catch (err) {
        console.error('[OPNSKIN] Failed to report trade history:', err);
        captureError(err, { context: 'reportTradeHistoryComplete', transactionId: escrowTx.transactionId });
      }
    }
  }
}

/**
 * Re-check Trade History for a single escrow trade at verification time (J+8).
 * Used by the escrow-verifier to detect rollbacks that happened between J+0 and J+8.
 *
 * Matched by exact Steam `tradeid` only — no candidate/class matching.
 *
 * Returns:
 *   - 'complete': trade shows status 3 (Complete) AND the pinned item moved
 *   - 'rollback': trade shows a hard rollback status (5, 6, 7, 11)
 *   - 'ambiguous': trade shows status 4 (Failed), 8 (RollbackFailed) or 9 (RollbackAbandoned) — needs admin review
 *   - 'not_found': no tradeid anchor, or trade not in history window (fall through to inventory check)
 */
export async function recheckTradeHistoryForRollback(
  escrowTrade: EscrowTradeInfo
): Promise<{ status: 'complete' | 'rollback' | 'ambiguous' | 'not_found'; steamTradeStatus?: number }> {
  if (!escrowTrade.steamTradeId) {
    return { status: 'not_found' };
  }

  let trades: SteamTradeHistoryEntry[];
  try {
    trades = await fetchTradeHistory(250);
  } catch (err) {
    console.error('[OPNSKIN] recheckTradeHistory: failed to fetch:', errorMessage(err));
    return { status: 'not_found' };
  }

  const steamTrade = trades.find(t => t.tradeid === escrowTrade.steamTradeId);
  if (!steamTrade) {
    return { status: 'not_found' };
  }

  if (HARD_ROLLBACK_STATUSES.includes(steamTrade.status)) {
    console.warn(`[OPNSKIN] recheckTradeHistory: HARD ROLLBACK for tx ${escrowTrade.transactionId} (status=${steamTrade.status})`);
    return { status: 'rollback', steamTradeStatus: steamTrade.status };
  }

  if (AMBIGUOUS_STATUSES.includes(steamTrade.status)) {
    console.warn(`[OPNSKIN] recheckTradeHistory: AMBIGUOUS status for tx ${escrowTrade.transactionId} (status=${steamTrade.status})`);
    return { status: 'ambiguous', steamTradeStatus: steamTrade.status };
  }

  const relevantAssets = escrowTrade.role === 'buyer'
    ? steamTrade.assets_received || []
    : steamTrade.assets_given || [];

  if (steamTrade.status === SteamTradeStatus.Complete && pinnedItemTransferred(escrowTrade, relevantAssets)) {
    console.log(`[OPNSKIN] recheckTradeHistory: still Complete for tx ${escrowTrade.transactionId}`);
    return { status: 'complete', steamTradeStatus: steamTrade.status };
  }

  return { status: 'not_found' };
}

/**
 * Report a trade reversal to the OpnSkin backend.
 */
async function reportTradeReversal(
  transactionId: string,
  data: { reason: string; steamTradeId: string; rollbackTradeId?: string }
): Promise<void> {
  const { apiPost } = await import('../api/opnskin-client');
  await apiPost('/api/extension/trade-reversal', {
    transactionId,
    ...data,
  });
}

/**
 * Report a completed trade (from Trade History) to the OpnSkin backend.
 * `verified` indicates whether the match was assetId-strong (true) or
 * candidate-only (false). The backend must only auto-release when verified=true.
 */
async function reportTradeHistoryComplete(
  transactionId: string,
  data: {
    steamTradeId: string;
    newAssetId?: string;
    status: number;
    verified: boolean;
    originalAssetIds?: string[];
  }
): Promise<void> {
  const { apiPost } = await import('../api/opnskin-client');
  await apiPost('/api/extension/trade-history', {
    transactionId,
    ...data,
  });
}
