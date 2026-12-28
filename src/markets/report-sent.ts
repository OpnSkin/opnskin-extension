/**
 * On Skins.com and White.Market the seller sends the Steam offer, then must
 * tell the site. The extension does the telling: it reads the seller's own
 * sent offers (as auto-delist does) and, when one gives exactly the sold item
 * to exactly that buyer for nothing in return, reports it. It never creates,
 * confirms or accepts an offer.
 */
import { fetchRecentOffers } from '../core/auto-delist';
import { browserSteamId } from '../core/value-recorder';
import { getAccessToken } from '../steam/access-token';
import { TradeOfferState, type SteamTradeOffer } from '../steam/steam-types';
import type { MarketApi, MarketSale } from './adapter';
import type { Market } from './keys';
import { tradePartner } from './trade-link';

/** Confirmed in Steam Guard: the buyer can see it. */
const REACHED_BUYER = new Set<number>([TradeOfferState.Active, TradeOfferState.Accepted, TradeOfferState.InEscrow]);

/** The seller's Steam offer that delivers this sale, null when there is none. */
export function offerFor(sale: MarketSale, sent: SteamTradeOffer[]): SteamTradeOffer | null {
  const buyer = tradePartner(sale.sendTo?.tradeUrl);
  if (!buyer || !sale.asset) return null;
  return sent.find((o) =>
    REACHED_BUYER.has(o.trade_offer_state)
    && String(o.accountid_other) === buyer
    && !o.items_to_receive?.length
    && o.items_to_give?.length === 1
    && String(o.items_to_give[0].assetid) === sale.asset) ?? null;
}

/** Reports what has been sent; answers the sales with those moved to their next step. */
export async function reportSentTrades(sales: MarketSale[], apis: Map<Market, MarketApi>): Promise<MarketSale[]> {
  if (!sales.some((s) => s.sendTo)) return sales;
  const [steamId, token] = await Promise.all([browserSteamId(), getAccessToken().catch(() => null)]);
  if (!steamId || token?.steamId !== steamId) return sales;
  const sent = (await fetchRecentOffers(token.token).catch(() => null))?.sent ?? [];
  return Promise.all(sales.map(async (sale) => {
    const offer = offerFor(sale, sent);
    const report = apis.get(sale.market)?.reportSent;
    if (!offer || !sale.sendTo || !report) return sale;
    try {
      await report(sale.sendTo.ref, String(offer.tradeofferid));
      return { ...sale, step: 2, wait: 'buyer' as const, until: null, sendTo: undefined };
    } catch (e) {
      console.warn('[OPNSKIN] sent trade not reported:', sale.market, (e as Error)?.message); // tried again on the next pass
      return sale;
    }
  }));
}
