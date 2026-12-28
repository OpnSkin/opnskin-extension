export interface OpnskinTransaction {
  id: string;
  offerId: string;
  /** Bundle: several transactions sent in one Steam offer. */
  tradeGroupId?: string | null;
  /** When payout happens at the latest (escrow end, + 24 h on the Stripe rail). */
  releaseAt?: string | null;
  itemClassId?: string | null;
  itemInstanceId?: string | null;
  itemFloat?: number | null;
  status: TransactionStatus;
  buyerId: string;
  sellerId: string;
  createdAt: string;
  expiresAt: string | null;
  detectionStartedAt: string | null;
  tradeSentAt: string | null;
  // T+2h buyer-inaction trigger. When non-null, the seller's extension must
  // cancel the Steam trade and POST /api/extension/confirm-trade-cancelled.
  cancelRequestedAt: string | null;
  escrowUntil: string | null;
  steamTradeOfferId: string | null;
  isBuyer: boolean;
  isSeller: boolean;
  buyer_accepted: boolean;
  seller_accepted: boolean;
  buyer_inventory_public: boolean;
  autoConfirmed: boolean;
  offer: {
    id: string;
    price: number;
    /** Steam assetid pinned at listing time: the exact item to send. */
    itemId?: string;
    item: {
      name: string;
      image: string;
      game: string;
    };
  };
  buyer: {
    id: string;
    name: string;
    avatar: string;
    steamId: string;
    tradeUrl: string;
  };
  seller: {
    id: string;
    name: string;
    avatar: string;
    steamId: string;
  };
}

export type TransactionStatus =
  | 'PENDING'
  | 'ACCEPTED'
  | 'TRADE_SENT'
  | 'IN_ESCROW'
  | 'COMPLETED'
  | 'REFUNDED'
  | 'CANCELLED'
  | 'REFUSED'
  | 'EXPIRED'
  | 'API_SCAM_DETECTED'
  | 'ADMIN_REVIEW'
  | 'PENDING_VERIFICATION';

export interface PendingAction {
  transaction: OpnskinTransaction;
  // 'cancel_trade' is silent (no badge, no popup) — the extension cancels
  // Steam-side via access_token then confirms to OpnSkin. Triggered by the
  // backend setting tx.cancelRequestedAt at T+2h buyer-inaction.
  action: 'send_trade' | 'confirm_sent' | 'accept_trade' | 'confirm_receipt' | 'cancel_trade' | 'accept_sale';
}

export interface ReceiptItem {
  assetid: string;
  classid: string;
  instanceid: string;
  name: string;
}

export interface ExtensionMessage {
  type:
    | 'SP_SWEEP_CROSSLIST'
    | 'SP_ELSEWHERE_ONLY'
    | 'SP_MARKET_SALES'
    | 'GET_PENDING_ACTIONS'
    | 'PENDING_ACTIONS_RESULT'
    | 'CONFIRM_SENT'
    | 'CONFIRM_RECEIPT'
    | 'ACTION_RESULT'
    | 'TRADE_OFFER_CREATED'
    | 'TRADE_OFFER_SENT'
    | 'TRADE_OFFER_ACCEPTED'
    | 'STORE_PENDING_ACCEPT'
    | 'GET_PENDING_ACCEPT'
    | 'STORE_TRADE_DATA'
    | 'ON_RECEIPT_PAGE'
    | 'OPEN_TRADE_URL'
    | 'FETCH_ACCESS_TOKEN'
    | 'START_TRADE_MONITOR'
    | 'TRADE_MONITOR_UPDATE' | 'FORCE_INVENTORY' | 'SELL_SYNC_INVENTORY' /* with optional appid */
    | 'CHECK_TRADE_OFFER_STATE'
    | 'SP_READ_HISTORY'
    | 'SP_REVERSED_TRADES'
    | 'SP_SWEEP_LISTINGS';
  payload?: any;
}
