import { confirmSent, fetchActiveTrades } from '../api/opnskin-client';
import { cancelOutgoingTradeOffer } from './cancel-trade';
import { captureError } from '../utils/sentry';

/**
 * Report a sent offer to OpnSkin; withdraw it from Steam when the sale is over.
 *
 * The send timeout (or a refusal, or a trade restriction) can refund the buyer
 * moments before the seller's offer goes out. OpnSkin then refuses the "sent",
 * but the offer is live on Steam and the buyer could accept items they no
 * longer pay for. When the server no longer lists the transaction as in
 * flight, the seller's own session cancels the offer it just made.
 */
export async function confirmSentOrWithdraw(
  transactionId: string,
  tradeOfferId: string,
): Promise<{ success: boolean; withdrawn?: boolean }> {
  try {
    return await confirmSent(transactionId, tradeOfferId);
  } catch (err) {
    let inFlight = true;
    try {
      const { trades } = await fetchActiveTrades();
      inFlight = trades.some((t) => t.transactionId === transactionId);
    } catch {
      // Unknown: keep the offer. The next report or the monitor decides.
    }
    if (inFlight) throw err;

    console.warn(`[OPNSKIN] tx ${transactionId} is no longer in flight, withdrawing offer #${tradeOfferId}`);
    const result = await cancelOutgoingTradeOffer(tradeOfferId);
    if (!result.success && !result.alreadyAccepted) {
      captureError(new Error(`withdraw offer failed: ${result.error}`), {
        context: 'confirmSentOrWithdraw',
        transactionId,
        tradeOfferId,
      });
    }
    return { success: false, withdrawn: result.success };
  }
}
