/**
 * Types for Steam Web API responses (IEconService).
 */

export enum TradeOfferState {
  Invalid = 1,
  Active = 2,
  Accepted = 3,
  Countered = 4,
  Expired = 5,
  Canceled = 6,
  Declined = 7,
  InvalidItems = 8,
  CreatedNeedsConfirmation = 9,
  CanceledBySecondFactor = 10,
  InEscrow = 11,
}

export const TRADE_OFFER_STATE_NAMES: Record<number, string> = {
  [TradeOfferState.Invalid]: 'Invalid',
  [TradeOfferState.Active]: 'Active',
  [TradeOfferState.Accepted]: 'Accepted',
  [TradeOfferState.Countered]: 'Countered',
  [TradeOfferState.Expired]: 'Expired',
  [TradeOfferState.Canceled]: 'Canceled',
  [TradeOfferState.Declined]: 'Declined',
  [TradeOfferState.InvalidItems]: 'InvalidItems',
  [TradeOfferState.CreatedNeedsConfirmation]: 'CreatedNeedsConfirmation',
  [TradeOfferState.CanceledBySecondFactor]: 'CanceledBySecondFactor',
  [TradeOfferState.InEscrow]: 'InEscrow',
};

export interface SteamTradeItem {
  appid: number;
  contextid: string;
  assetid: string;
  classid: string;
  instanceid: string;
  amount: string;
  missing?: boolean;
  est_usd?: string;
  /** Present in trade history / receipt: the new asset ID after transfer */
  new_assetid?: string;
  /** Present in trade history / receipt: the new context ID after transfer */
  new_contextid?: string;
}

export interface SteamTradeOffer {
  tradeofferid: string;
  accountid_other: number;
  message: string;
  expiration_time: number;
  trade_offer_state: TradeOfferState;
  items_to_give?: SteamTradeItem[];
  items_to_receive?: SteamTradeItem[];
  is_our_offer: boolean;
  time_created: number;
  time_updated: number;
  from_real_time_trade: boolean;
  escrow_end_date: number;
  confirmation_method: number;
  tradeid?: string;
}

export interface SteamTradeOffersResponse {
  response: {
    trade_offers_sent?: SteamTradeOffer[];
    trade_offers_received?: SteamTradeOffer[];
    next_cursor?: number;
  };
}

export interface SteamTradeOfferResponse {
  response: {
    offer?: SteamTradeOffer;
  };
}

/** steamcommunity.com/inventory: the fields the extension reads. Steam sends more, and omits any of these. */
export interface SteamInventoryAsset {
  assetid: string;
  classid: string;
  instanceid?: string;
  amount?: string;
}

export interface SteamInventoryDescription {
  classid: string;
  instanceid?: string;
  market_hash_name?: string;
  tradable?: number | boolean;
  marketable?: number | boolean;
}

export interface SteamAssetProperty {
  name?: string;
  float_value?: number | string;
  int_value?: number | string;
}

export interface SteamInventoryPage {
  success?: number | boolean;
  error?: string;
  assets?: SteamInventoryAsset[];
  descriptions?: SteamInventoryDescription[];
  asset_properties?: Array<{ assetid?: string; asset_properties?: SteamAssetProperty[] }>;
  more?: number | boolean;
  more_items?: number | boolean;
  last_assetid?: string;
  total_inventory_count?: number;
}
