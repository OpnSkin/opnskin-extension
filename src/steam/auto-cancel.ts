import { confirmTradeCancelled, getOpnSkinSteamId } from '../api/opnskin-client';
import { captureError } from '../utils/sentry';
import type { PendingAction } from '../utils/types';
import { getAccessToken } from './access-token';
import { cancelOutgoingTradeOffer } from './cancel-trade';
import { TradeOfferState } from './steam-types';
import { steamAccountMatches } from './trade-monitor';
import { fetchTradeOfferState } from './trade-offer';

/**
 * Execute one auto-cancel: call Steam's CancelTradeOffer with the seller's
 * session cookie, then notify OpnSkin for every transaction riding on that
 * offer (one for a single purchase, all of a bundle's) so it commits the
 * CANCELLED + refund. If Steam reports the buyer accepted concurrently we
 * DON'T confirm the cancel — the normal escrow flow takes over and the txs
 * flip to IN_ESCROW on the next monitor tick. If the cancel itself fails
 * (network, 429), we skip the confirm and the next pollActions tick retries
 * naturally — the backend keeps cancelRequestedAt set so the action stays in
 * the queue.
 */
export async function processCancelTrade(tradeOfferId: string, actions: PendingAction[]): Promise<void> {
  try {
    const result = await cancelOutgoingTradeOffer(tradeOfferId);

    if (result.alreadyAccepted) {
      // "No longer active" covers two opposite cases: the buyer accepted
      // (escrow takes over, never confirm a cancel), or the offer is already
      // cancelled — by an earlier tick whose confirm did not land, or by the
      // seller by hand. Only the second may be confirmed, so ask Steam which.
      const state = await fetchTradeOfferState(tradeOfferId).catch(() => null);
      const cancelled = state === TradeOfferState.Canceled || state === TradeOfferState.Declined || state === TradeOfferState.CanceledBySecondFactor;
      if (!cancelled) {
        console.log(`[OPNSKIN] Trade #${tradeOfferId} no longer active (state=${state}), skipping cancel`);
        return;
      }
      console.log(`[OPNSKIN] Trade #${tradeOfferId} already cancelled (state=${state}), confirming`);
    } else if (result.noMatch) {
      // The seller's account has no such offer: the id it reported was never
      // a real offer, so nothing is on its way to the buyer and the refund is
      // owed. Without this, a made-up id kept the trade in TRADE_SENT for
      // good, the cancel failing on every tick. Only conclusive on the
      // OpnSkin account's own Steam session, and only when Steam's API agrees
      // it knows no such offer.
      const expected = await getOpnSkinSteamId().catch(() => null);
      const token = await getAccessToken().catch(() => null);
      if (!expected || !token || !(await steamAccountMatches(token, expected))) {
        console.warn(`[OPNSKIN] Trade #${tradeOfferId} unknown, but not on the OpnSkin Steam account: not confirming`);
        return;
      }
      const state = await fetchTradeOfferState(tradeOfferId).catch(() => 'error' as const);
      if (state !== undefined) {
        console.warn(`[OPNSKIN] Trade #${tradeOfferId} cancel said unknown but the API answers state=${state}: retrying later`);
        return;
      }
      console.log(`[OPNSKIN] Trade #${tradeOfferId} does not exist on this account, confirming the cancel`);
    } else if (!result.success) {
      console.warn(`[OPNSKIN] Cancel failed for #${tradeOfferId}: ${result.error}`);
      return; // retry next tick
    }
  } catch (err) {
    console.error(`[OPNSKIN] processCancelTrade error for offer #${tradeOfferId}:`, err);
    captureError(err, { context: 'processCancelTrade', tradeOfferId });
    return;
  }

  for (const action of actions) {
    const tx = action.transaction;
    try {
      await confirmTradeCancelled(tx.id);
      console.log(`[OPNSKIN] Confirmed cancel of tx ${tx.id}`);
    } catch (err) {
      // The offer is cancelled on Steam; the next tick finds it cancelled
      // (above) and confirms again.
      console.error(`[OPNSKIN] confirm-trade-cancelled error for ${tx.id}:`, err);
      captureError(err, { context: 'processCancelTrade', transactionId: tx.id });
    }
  }
}
