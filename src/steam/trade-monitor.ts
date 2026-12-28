import { getAccessToken, clearAccessToken, AccessToken } from './access-token';
import {
  SteamTradeOffer,
  SteamTradeOffersResponse,
  TradeOfferState,
  TRADE_OFFER_STATE_NAMES,
} from './steam-types';
import {
  confirmReceipt,
  reportRollback,
  notifyTradeStatus,
  apiPost,
  fetchActiveTrades,
  detectIncomingTrade,
  ActiveTrade,
  ApiError,
} from '../api/opnskin-client';
import { checkTradeHistory, EscrowTradeInfo } from './trade-history';
import { confirmSentOrWithdraw } from './confirm-sent';
import { accountIdToSteamId64 } from '../core/messages';
import { errorMessage } from '../utils/errors';
import { captureError } from '../utils/sentry';

/**
 * An offer left unconfirmed on Steam Guard mobile longer than this is
 * cancelled. Not CSFloat's 60 min: OpnSkin gives the seller 2 h to send plus
 * 2 h to answer "did you send it?", and a
 * seller confirming at 1 h 30 is on time. After 4 h the buyer has been
 * refunded, and an offer confirmed then would deliver a sale that is gone.
 */
const UNCONFIRMED_OFFER_MAX_AGE_MS = 4 * 60 * 60 * 1000;

const STORAGE_KEY = 'opnskin_monitored_trades';

/** Same duration as the server's escrow */
const ESCROW_HOLD_MS =
  7 * 24 * 60 * 60 * 1000 + 1 * 60 * 60 * 1000 + 45 * 60 * 1000;

// ~9 days — covers escrow hold (~7d1h45m) + buffer for monitoring
const ESCROW_MONITOR_TIMEOUT = 9 * 24 * 60 * 60 * 1000;
// 1 hour — pending phase (waiting for trade acceptance)
const PENDING_MONITOR_TIMEOUT = 60 * 60 * 1000;

export interface MonitoredTrade {
  transactionId: string;
  tradeOfferId: string;
  role: 'seller' | 'buyer';
  startedAt: number;
  phase: 'pending' | 'escrow';
  escrowUntil?: number;
  steamTradeId?: string;
  /** Offer.itemId — asset pinned at listing, authoritative for bait-and-switch. */
  expectedAssetId?: string;
  newAssetId?: string;
  itemClassId?: string;
  itemInstanceId?: string;
  otherSteamId?: string; // SteamID of the other party
}

/**
 * Adds a trade to the monitoring list in chrome.storage.local.
 */
export async function addTradeToMonitor(trade: Omit<MonitoredTrade, 'phase'> & { phase?: string }): Promise<void> {
  const current = await getMonitoredTrades();
  const fullTrade: MonitoredTrade = {
    phase: 'pending',
    ...trade,
  } as MonitoredTrade;

  const idx = current.findIndex((t) => t.transactionId === trade.transactionId);
  if (idx !== -1) {
    current[idx] = { ...current[idx], ...fullTrade };
  } else {
    current.push(fullTrade);
  }

  await chrome.storage.local.set({ [STORAGE_KEY]: current });
  console.log(`[OPNSKIN] Trade added to monitor: tx=${trade.transactionId}, offer=${trade.tradeOfferId}, role=${trade.role}, phase=${fullTrade.phase}`);
}

/**
 * Removes a trade from the monitoring list.
 */
async function removeTradeFromMonitor(transactionId: string): Promise<void> {
  const current = await getMonitoredTrades();
  const filtered = current.filter((t) => t.transactionId !== transactionId);
  await chrome.storage.local.set({ [STORAGE_KEY]: filtered });
}

/**
 * Update a monitored trade in storage.
 */
async function updateMonitoredTrade(transactionId: string, updates: Partial<MonitoredTrade>): Promise<void> {
  const current = await getMonitoredTrades();
  const idx = current.findIndex((t) => t.transactionId === transactionId);
  if (idx !== -1) {
    current[idx] = { ...current[idx], ...updates };
    await chrome.storage.local.set({ [STORAGE_KEY]: current });
  }
}

export async function getMonitoredTrades(): Promise<MonitoredTrade[]> {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  return (stored[STORAGE_KEY] || []) as MonitoredTrade[];
}

/**
 * Drop local entries the server no longer lists for this OpnSkin account.
 *
 * The local list is a cache of the server's, not a second source of truth.
 * Entries outlive their reason otherwise: a trade that settled, or one that
 * belongs to the OpnSkin account this browser was logged into before. The
 * latter is the dangerous kind: every report about it is refused (403), and
 * the entry sits in the queue for days. Only call this with a list the server
 * actually returned; a failed fetch must leave the cache alone.
 */
async function pruneTradesNotOnServer(serverTrades: ActiveTrade[]): Promise<void> {
  const local = await getMonitoredTrades();
  const onServer = new Set(serverTrades.map((t) => t.transactionId));
  const kept = local.filter((t) => onServer.has(t.transactionId));
  if (kept.length === local.length) return;
  await chrome.storage.local.set({ [STORAGE_KEY]: kept });
  console.log(`[OPNSKIN] Dropped ${local.length - kept.length} monitored trade(s) the server no longer lists`);
}

/**
 * Merge the server's canonical in-flight trades into the local monitor list.
 * Only entries that already have a Steam tradeOfferId are added (ACCEPTED
 * buyer-side trades have none yet and are handled by the recovery scan).
 * Existing local entries are preserved (local has fresher escrow capture).
 */
async function mergeServerTradesIntoMonitor(serverTrades: ActiveTrade[]): Promise<void> {
  if (!serverTrades.length) return;
  const local = await getMonitoredTrades();
  const known = new Set(local.map((t) => t.transactionId));

  for (const st of serverTrades) {
    if (!st.tradeOfferId) continue;
    if (known.has(st.transactionId)) {
      // Local entry exists (fresher escrow capture) — only backfill the
      // server-authoritative anchors it may lack.
      const localEntry = local.find((t) => t.transactionId === st.transactionId);
      const backfill: Partial<MonitoredTrade> = {};
      if (!localEntry?.expectedAssetId && st.expectedAssetId) backfill.expectedAssetId = st.expectedAssetId;
      if (!localEntry?.steamTradeId && st.steamTradeId) backfill.steamTradeId = st.steamTradeId;
      if (Object.keys(backfill).length > 0) {
        await updateMonitoredTrade(st.transactionId, backfill);
      }
      continue;
    }

    await addTradeToMonitor({
      transactionId: st.transactionId,
      tradeOfferId: st.tradeOfferId,
      role: st.role,
      startedAt: Date.now(),
      phase: st.phase,
      ...(st.escrowUntil ? { escrowUntil: new Date(st.escrowUntil).getTime() } : {}),
      ...(st.steamTradeId ? { steamTradeId: st.steamTradeId } : {}),
      ...(st.expectedAssetId ? { expectedAssetId: st.expectedAssetId } : {}),
      ...(st.newAssetId ? { newAssetId: st.newAssetId } : {}),
      ...(st.itemClassId ? { itemClassId: st.itemClassId } : {}),
      ...(st.itemInstanceId ? { itemInstanceId: st.itemInstanceId } : {}),
      ...(st.otherSteamId ? { otherSteamId: st.otherSteamId } : {}),
    });
    console.log(`[OPNSKIN] Resumed trade ${st.transactionId} from server (status=${st.status}, role=${st.role})`);
  }
}

/**
 * Recovery for trades whose offer id the server does not have: find the Steam
 * offer for this transaction in our own offers and report it. For an ACCEPTED
 * trade the backend advances it to TRADE_SENT; for a TRADE_SENT one (marked
 * sent by hand, before the offer id was required) it records the id, which is
 * what every later step needs: the acceptance monitor, the buyer-inaction
 * cancel and the trade-history check all look the trade up by it.
 *
 *  - seller: our SENT offers. Covers offers sent from another browser or
 *    machine, the Steam client or the mobile app, which the tradeoffer/new
 *    content script in this browser never saw.
 *  - buyer: our RECEIVED offers, the independent witness when the seller's
 *    side is lost entirely.
 *
 * The offer must go to/come from the counterparty and contain the pinned
 * asset. The backend re-runs both checks, so this is safe to call every tick.
 */
async function processAcceptedRecovery(
  st: ActiveTrade,
  steamOffers: SteamTradeOffer[],
): Promise<void> {
  const isSeller = st.role === 'seller';
  // A seller-side offer still waiting for its mobile confirmation is not sent
  // yet: the buyer can't see it. The next tick picks it up once it's Active.
  const states = isSeller
    ? [TradeOfferState.Active, TradeOfferState.Accepted, TradeOfferState.InEscrow]
    : [
        TradeOfferState.Active,
        TradeOfferState.CreatedNeedsConfirmation,
        TradeOfferState.Accepted,
        TradeOfferState.InEscrow,
      ];
  const candidates = steamOffers.filter(
    (o) => o.is_our_offer === isSeller && states.includes(o.trade_offer_state),
  );

  for (const offer of candidates) {
    const partnerSteamId = offer.accountid_other
      ? accountIdToSteamId64(offer.accountid_other) ?? undefined
      : undefined;

    // Must be with the expected counterparty. The seller path requires it.
    if (isSeller && (!st.otherSteamId || !partnerSteamId)) continue;
    if (st.otherSteamId && partnerSteamId && partnerSteamId !== st.otherSteamId) {
      continue;
    }

    // Original asset ids, plus post-trade ids when Steam includes them.
    const moving = (isSeller ? offer.items_to_give : offer.items_to_receive) || [];
    const itemAssetIds = Array.from(
      new Set(
        moving
          .flatMap((it) => [it.assetid, it.new_assetid])
          .filter((s): s is string => typeof s === 'string' && s.length > 0),
      ),
    );
    if (itemAssetIds.length === 0) continue;

    // If we know the pinned asset, require it to be in the offer.
    if (st.expectedAssetId && !itemAssetIds.includes(st.expectedAssetId)) {
      continue;
    }

    try {
      const res = await detectIncomingTrade({
        transactionId: st.transactionId,
        tradeOfferId: offer.tradeofferid,
        ...(partnerSteamId ? { partnerSteamId } : {}),
        itemAssetIds,
      });
      if (res.success) {
        console.log(
          `[OPNSKIN] ${st.role} recovery: tx ${st.transactionId} (${st.status}) linked to offer ${offer.tradeofferid}` +
            (res.alreadySent ? ' (already sent)' : ''),
        );
        // Monitor it from here as a normal pending trade.
        await addTradeToMonitor({
          transactionId: st.transactionId,
          tradeOfferId: offer.tradeofferid,
          role: st.role,
          startedAt: Date.now(),
          phase: 'pending',
          ...(st.expectedAssetId ? { expectedAssetId: st.expectedAssetId } : {}),
          ...(partnerSteamId ? { otherSteamId: partnerSteamId } : {}),
        });
        return;
      }
    } catch (err) {
      console.warn(
        `[OPNSKIN] ${st.role} recovery detect-incoming-trade failed for tx ${st.transactionId}:`,
        errorMessage(err),
      );
    }
  }
}

/** Server trades still missing their Steam offer id: the recovery scan's work. */
function needsOfferRecovery(st: ActiveTrade): boolean {
  return (st.status === 'ACCEPTED' || st.status === 'TRADE_SENT') && !st.tradeOfferId;
}

/**
 * True when the Steam session behind `token` is the OpnSkin account's own.
 * The token is cached for 30 minutes, so a mismatch is re-checked once against
 * a fresh one before giving up: the user may just have switched accounts.
 */
export async function steamAccountMatches(token: AccessToken, expectedSteamId: string | null): Promise<boolean> {
  if (!expectedSteamId || !token.steamId || token.steamId === expectedSteamId) return true;
  await clearAccessToken();
  try {
    const fresh = await getAccessToken();
    if (!fresh.steamId || fresh.steamId === expectedSteamId) return true;
    console.warn(
      `[OPNSKIN] Steam account mismatch: this browser is logged into ${fresh.steamId}, OpnSkin expects ${expectedSteamId}. Trade monitoring paused here.`,
    );
  } catch (err) {
    console.warn('[OPNSKIN] Steam account check failed:', errorMessage(err));
  }
  return false;
}

/**
 * Core monitoring loop — dual channel (Trade Offers + Trade History).
 * Called every 3 minutes by the background alarm.
 *
 * Phase 'pending': detect trade acceptance/cancellation via GetTradeOffers
 * Phase 'escrow': monitor for reversals via GetTradeOffers + GetTradeHistory
 */
export async function checkMonitoredTrades(): Promise<void> {
  // Server-authoritative resume: the backend is the source of truth for which
  // trades are still in flight. Merge them into the local monitor so a fresh
  // browser / re-login / other device picks up trades it never started locally.
  let serverTrades: ActiveTrade[] = [];
  let expectedSteamId: string | null = null;
  try {
    const res = await fetchActiveTrades();
    serverTrades = res.trades || [];
    expectedSteamId = res.steamId ?? null;
    await pruneTradesNotOnServer(serverTrades);
    await mergeServerTradesIntoMonitor(serverTrades);
  } catch (err) {
    console.warn('[OPNSKIN] active-trades resume fetch failed:', errorMessage(err));
  }

  const trades = await getMonitoredTrades();
  // Trades with no offer id yet are handled by the recovery scan, not the
  // local monitor list.
  const hasAcceptedRecovery = serverTrades.some(needsOfferRecovery);
  if (!trades.length && !hasAcceptedRecovery) return;

  console.log(`[OPNSKIN] Checking ${trades.length} monitored trade(s) via Steam API`);

  // 1. Remove expired monitors
  const now = Date.now();
  for (const trade of trades) {
    const timeout = trade.phase === 'escrow' ? ESCROW_MONITOR_TIMEOUT : PENDING_MONITOR_TIMEOUT;
    if (now - trade.startedAt > timeout) {
      console.warn(`[OPNSKIN] Monitor timeout for tx ${trade.transactionId} (phase=${trade.phase})`);
      await removeTradeFromMonitor(trade.transactionId);
    }
  }

  const activeTrades = await getMonitoredTrades();
  if (!activeTrades.length && !hasAcceptedRecovery) return;

  // 2. Fetch JWT
  let accessToken: AccessToken;
  try {
    accessToken = await getAccessToken();
  } catch (err) {
    console.error('[OPNSKIN] Failed to get JWT for monitoring:', errorMessage(err));
    return;
  }

  // 2b. This browser must be logged into the OpnSkin account's Steam account.
  // Otherwise every offer below belongs to someone else: a "not found" would
  // read as a cancelled trade. Stand down; another browser or the popup
  // warning covers it.
  if (!(await steamAccountMatches(accessToken, expectedSteamId))) return;

  // 3. Fetch trade offers via Steam Web API (CANAL A)
  let steamOffers: SteamTradeOffer[] = [];
  try {
    steamOffers = await fetchTradeOffersApi(accessToken.token);
  } catch (err) {
    console.error('[OPNSKIN] Steam API fetch error:', errorMessage(err));
    if (errorMessage(err).includes('401')) {
      console.warn('[OPNSKIN] Steam API 401. Clearing token.');
      await clearAccessToken({ refusedBySteam: true });
      try {
        accessToken = await getAccessToken();
        steamOffers = await fetchTradeOffersApi(accessToken.token);
      } catch (retryErr) {
        console.error('[OPNSKIN] JWT refresh failed:', retryErr);
        return;
      }
    } else {
      return;
    }
  }

  // 3b. Recovery: trades with no offer id. The seller scans its sent offers,
  // the buyer its received ones, and the backend links the offer.
  for (const st of serverTrades) {
    if (!needsOfferRecovery(st)) continue;
    await processAcceptedRecovery(st, steamOffers);
  }

  // 4. Process pending-phase trades (CANAL A: Trade Offers)
  const pendingTrades = activeTrades.filter(t => t.phase === 'pending');
  for (const trade of pendingTrades) {
    await processPendingTrade(trade, steamOffers);
  }

  // 5. Process escrow-phase trades (CANAL A: state change detection)
  const escrowTrades = activeTrades.filter(t => t.phase === 'escrow');
  for (const trade of escrowTrades) {
    await processEscrowTrade(trade, steamOffers);
  }

  // 6. CANAL B: Trade History check for all escrow trades
  if (escrowTrades.length > 0) {
    const escrowTradeInfos: EscrowTradeInfo[] = [];
    for (const t of escrowTrades) {
      // The steam tradeid is the unique anchor for trade-history matching.
      // If the escrow transition didn't capture it (trade resumed from the
      // server), resolve it from the offers we just fetched and persist it.
      let steamTradeId = t.steamTradeId;
      const offer = steamOffers.find(o => o.tradeofferid === t.tradeOfferId);
      if (!steamTradeId) {
        if (offer?.tradeid) {
          steamTradeId = offer.tradeid;
          await updateMonitoredTrade(t.transactionId, { steamTradeId });
          console.log(`[OPNSKIN] Resolved tradeid=${steamTradeId} for tx ${t.transactionId} from offer #${t.tradeOfferId}`);
          // Tell the server too: an escrow trade it holds without a tradeid
          // has no rollback watch until it does (trade-status stores it only
          // where it is missing).
          try {
            await notifyTradeStatus(t.tradeOfferId, TradeOfferState.Accepted, steamTradeId);
          } catch (err) {
            console.warn(`[OPNSKIN] Could not report tradeid for tx ${t.transactionId}:`, errorMessage(err));
          }
        }
      } else if (offer?.tradeid && offer.tradeid !== steamTradeId && isAccepted(offer.trade_offer_state)) {
        // The id came from the server, so perhaps from the other side: Steam's
        // own answer in this browser is the true one.
        steamTradeId = offer.tradeid;
        await reportOtherTradeId(t, steamTradeId);
      }
      escrowTradeInfos.push({
        transactionId: t.transactionId,
        tradeOfferId: t.tradeOfferId,
        steamTradeId,
        expectedAssetId: t.expectedAssetId,
        newAssetId: t.newAssetId,
        itemClassId: t.itemClassId,
        itemInstanceId: t.itemInstanceId,
        role: t.role,
        otherSteamId: t.otherSteamId,
      });
    }

    try {
      await checkTradeHistory(escrowTradeInfos);
    } catch (err) {
      console.error('[OPNSKIN] Trade History check failed:', err);
      captureError(err, { context: 'checkTradeHistory' });
    }
  }
}

/** The offer went through on Steam, with or without a Steam hold. */
function isAccepted(state: TradeOfferState): boolean {
  return state === TradeOfferState.Accepted || state === TradeOfferState.InEscrow;
}

/**
 * Steam gives this offer another trade id than the one the server holds: one
 * side made its up. The server answers 409 and sends the sale to an admin.
 * Kept locally only once the server has the report, so that a failed call is
 * made again on the next tick.
 */
async function reportOtherTradeId(trade: MonitoredTrade, steamTradeId: string): Promise<void> {
  console.warn(`[OPNSKIN] tx ${trade.transactionId}: Steam gives tradeid ${steamTradeId}, the server holds ${trade.steamTradeId}`);
  try {
    await notifyTradeStatus(trade.tradeOfferId, TradeOfferState.Accepted, steamTradeId);
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 409)) {
      console.warn(`[OPNSKIN] Could not report the tradeid of tx ${trade.transactionId}:`, errorMessage(err));
      return;
    }
  }
  await updateMonitoredTrade(trade.transactionId, { steamTradeId });
}

/**
 * Process a trade in 'pending' phase — detect acceptance, cancellation, etc.
 */
async function processPendingTrade(trade: MonitoredTrade, steamOffers: SteamTradeOffer[]): Promise<void> {
  const offerData = steamOffers.find((o) => o.tradeofferid === trade.tradeOfferId);

  if (!offerData) {
    console.log(`[OPNSKIN] Trade #${trade.tradeOfferId} not found in Steam API response (yet)`);
    return;
  }

  const state = offerData.trade_offer_state;
  const stateName = TRADE_OFFER_STATE_NAMES[state] || `Unknown(${state})`;

  console.log(`[OPNSKIN] API: Trade #${trade.tradeOfferId} state=${stateName} (Role=${trade.role}, phase=pending)`);

  try {
    if (state === TradeOfferState.CreatedNeedsConfirmation) {
      // Waiting for the seller's Steam Guard mobile confirmation. Like
      // CSFloat: an offer still unconfirmed after the send window is cancelled, so it
      // cannot be confirmed (and accepted) long after the sale moved on.
      // Never inside the seller's send window (see UNCONFIRMED_OFFER_MAX_AGE_MS).
      // Only our own sent offer, re-checked through the Steam API above.
      const ageMs = Date.now() - (offerData.time_created ?? 0) * 1000;
      if (trade.role === 'seller' && offerData.time_created && ageMs > UNCONFIRMED_OFFER_MAX_AGE_MS) {
        const { cancelOutgoingTradeOffer } = await import('./cancel-trade');
        const res = await cancelOutgoingTradeOffer(trade.tradeOfferId);
        console.warn(`[OPNSKIN] Offer #${trade.tradeOfferId} unconfirmed for ${Math.round(ageMs / 60000)} min: cancel ${res.success ? 'done' : `failed (${res.error})`}`);
        if (res.success && !res.alreadyAccepted) await removeTradeFromMonitor(trade.transactionId);
      }
      return;
    }

    if (state === TradeOfferState.Active) {
      if (trade.role === 'seller') {
        console.log(`[OPNSKIN] Trade #${trade.tradeOfferId} Active. Calling confirm-sent...`);
        await removeTradeFromMonitor(trade.transactionId);
        const result = await confirmSentOrWithdraw(trade.transactionId, trade.tradeOfferId);
        console.log(`[OPNSKIN] confirm-sent result:`, result);
      }
      return;
    }

    if (isAccepted(state)) {
      // Notify backend: TRADE_SENT → IN_ESCROW (no longer triggers instant release)
      console.log(`[OPNSKIN] Trade #${trade.tradeOfferId} Accepted. Notifying backend (IN_ESCROW transition)...`);
      try {
        await notifyTradeStatus(trade.tradeOfferId, state, offerData.tradeid);
      } catch (err) {
        console.error(`[OPNSKIN] Error notifying trade status:`, err);
      }

      // Extract newAssetId and item identifiers
      const receivedItems = offerData.items_to_receive || [];
      const givenItems = offerData.items_to_give || [];
      const relevantItems = trade.role === 'buyer' ? receivedItems : givenItems;
      const firstItem = relevantItems[0];

      const newAssetId = firstItem?.new_assetid || firstItem?.assetid;
      const itemClassId = firstItem?.classid;
      const itemInstanceId = firstItem?.instanceid;

      // Buyer sends confirmReceipt (legacy flow, captures newAssetId)
      if (trade.role === 'buyer') {
        const receiptItems = receivedItems.map(item => ({
          assetid: item.new_assetid || item.assetid,
          classid: item.classid,
          instanceid: item.instanceid,
          name: '',
        }));

        try {
          await confirmReceipt(trade.transactionId, {
            tradeid: offerData.tradeid,
            receiptItems,
          });
        } catch (err) {
          console.error(`[OPNSKIN] confirm-receipt error:`, err);
        }
      }

      // Convert accountid_other (32-bit) to SteamID64
      const otherSteamId = offerData.accountid_other
        ? accountIdToSteamId64(offerData.accountid_other) ?? undefined
        : undefined;

      // Transition to escrow phase — keep monitoring
      const escrowUntil = Date.now() + ESCROW_HOLD_MS;
      await updateMonitoredTrade(trade.transactionId, {
        phase: 'escrow',
        escrowUntil,
        steamTradeId: offerData.tradeid,
        newAssetId,
        itemClassId,
        itemInstanceId,
        otherSteamId,
      });

      console.log(`[OPNSKIN] Trade #${trade.tradeOfferId} → escrow phase (until ${new Date(escrowUntil).toISOString()}). Captured: originalAssetId=${newAssetId}, classId=${itemClassId}, instanceId=${itemInstanceId}, otherSteamId=${otherSteamId}, items_to_give=${givenItems.length}, items_to_receive=${receivedItems.length}`);
      return;
    }

    if ([
      TradeOfferState.Canceled,
      TradeOfferState.Declined,
      TradeOfferState.InvalidItems,
      TradeOfferState.CanceledBySecondFactor,
    ].includes(state)) {
      console.log(`[OPNSKIN] Trade #${trade.tradeOfferId} ${stateName}, reporting rollback`);
      await removeTradeFromMonitor(trade.transactionId);
      try {
        await reportRollback(trade.transactionId, `Steam API: Trade #${trade.tradeOfferId} ${stateName}`);
      } catch (err) {
        console.error(`[OPNSKIN] Failed to report rollback:`, err);
      }
      return;
    }
  } catch (err) {
    console.error(`[OPNSKIN] Monitor processing error for #${trade.tradeOfferId}:`, err);
    captureError(err, { context: 'processPendingTrade', tradeOfferId: trade.tradeOfferId });
  }
}

/**
 * Process a trade in 'escrow' phase — detect state changes (reversals).
 * CANAL A: If the trade offer state is no longer Accepted/InEscrow, flag it.
 */
async function processEscrowTrade(trade: MonitoredTrade, steamOffers: SteamTradeOffer[]): Promise<void> {
  const offerData = steamOffers.find((o) => o.tradeofferid === trade.tradeOfferId);

  if (!offerData) {
    // Trade offer may have been cleaned from Steam's active list — normal for old trades
    return;
  }

  const state = offerData.trade_offer_state;
  const stateName = TRADE_OFFER_STATE_NAMES[state] || `Unknown(${state})`;

  // Accepted (3) and InEscrow (11) are normal states during escrow
  if (isAccepted(state)) {
    return; // All good
  }

  // Any other state during escrow = potential reversal
  console.warn(`[OPNSKIN] ESCROW STATE CHANGE: Trade #${trade.tradeOfferId} now ${stateName} (was Accepted). Reporting reversal.`);

  try {
    await apiPost('/api/extension/trade-reversal', {
      transactionId: trade.transactionId,
      reason: `trade_offer_state_change_during_escrow`,
      steamTradeId: trade.steamTradeId,
      newState: state,
    });
    await removeTradeFromMonitor(trade.transactionId);
  } catch (err) {
    console.error(`[OPNSKIN] Failed to report escrow reversal:`, err);
    captureError(err, { context: 'processEscrowTrade', tradeOfferId: trade.tradeOfferId });
  }
}

/**
 * Fetches sent AND received trade offers using the Steam Web API and JWT token.
 */
async function fetchTradeOffersApi(token: string): Promise<SteamTradeOffer[]> {
  const url = `https://api.steampowered.com/IEconService/GetTradeOffers/v1/?access_token=${token}&get_received_offers=true&get_sent_offers=true`;

  const resp = await fetch(url, {
    credentials: 'include',
  });

  if (!resp.ok) {
    throw new Error(`Steam API HTTP ${resp.status}`);
  }

  const data = (await resp.json()) as SteamTradeOffersResponse;

  const sent = data.response?.trade_offers_sent || [];
  const received = data.response?.trade_offers_received || [];

  return [...sent, ...received];
}
