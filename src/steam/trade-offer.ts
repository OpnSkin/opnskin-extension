import { clearAccessToken, getAccessToken } from './access-token';
import type { SteamTradeOffer, SteamTradeOfferResponse } from './steam-types';

/** One offer, read with the user's Steam access token; undefined when Steam knows no such offer. */
export async function fetchTradeOffer(tradeOfferId: string): Promise<SteamTradeOffer | undefined> {
  const token = await getAccessToken();
  const query = new URLSearchParams({ access_token: token.token, tradeofferid: tradeOfferId });
  const resp = await fetch(`https://api.steampowered.com/IEconService/GetTradeOffer/v1/?${query}`);
  if (resp.status === 401 || resp.status === 403) await clearAccessToken({ refusedBySteam: true });
  if (!resp.ok) throw new Error(`Steam API HTTP ${resp.status}`);
  const data: Partial<SteamTradeOfferResponse> | null = await resp.json();
  return data?.response?.offer;
}

export async function fetchTradeOfferState(tradeOfferId: string): Promise<number | undefined> {
  return (await fetchTradeOffer(tradeOfferId))?.trade_offer_state;
}
