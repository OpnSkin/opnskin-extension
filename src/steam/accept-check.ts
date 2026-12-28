import { fetchActiveTrades, type ActiveTrade } from '../api/opnskin-client';
import { accountIdToSteamId64 } from '../core/messages';
import { TradeOfferState, type SteamTradeOffer } from './steam-types';
import { fetchTradeOffer } from './trade-offer';

/**
 * The purchase an incoming Steam offer delivers, null when the extension must
 * not accept it for the user.
 *
 * A link or a page can only ask: anyone can send an offer that takes the
 * user's items, and a link to it that looks like OpnSkin's. The seller is not
 * believed either, since the offer id OpnSkin holds comes from them. So both
 * must agree: OpnSkin expects this very offer, and Steam says it comes from
 * the seller, holds what was bought, and asks for nothing in return.
 */
export async function purchaseDeliveredBy(tradeOfferId: string): Promise<ActiveTrade | null> {
  const { trades } = await fetchActiveTrades();
  const purchases = trades.filter((t) => t.role === 'buyer' && t.status === 'TRADE_SENT' && t.tradeOfferId === tradeOfferId);
  if (purchases.length === 0) return null;
  const offer = await fetchTradeOffer(tradeOfferId);
  return offer && delivers(offer, purchases) ? purchases[0] : null;
}

/** Pure: a gift from the seller holding every item bought (a bundle shares one offer). */
export function delivers(offer: SteamTradeOffer, purchases: ActiveTrade[]): boolean {
  if (offer.is_our_offer || offer.trade_offer_state !== TradeOfferState.Active) return false;
  if (offer.items_to_give?.length) return false;
  const partner = accountIdToSteamId64(offer.accountid_other);
  const received = new Set(offer.items_to_receive?.map((item) => item.assetid));
  return purchases.every(
    (p) => partner !== null && p.otherSteamId === partner && p.expectedAssetId !== null && received.has(p.expectedAssetId),
  );
}
