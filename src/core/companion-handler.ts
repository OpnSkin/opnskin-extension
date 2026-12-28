/**
 * Background-side handler for every CP_* message. Kept out of background.ts
 * so the trade assistant's orchestrator stays readable and the companion can
 * grow without touching it.
 */

import type { CompanionMessage, InventoryValueSnapshot } from './messages';
import { getPrices, addClassMap, getClassMap, getHistory } from './price-cache';
import { getSettings, updateSettings } from './settings';
import { getTransactions, getMe } from '../api/opnskin-client';
import { getDisplayCurrency } from './rates';
import { getAssetInfo } from './asset-info';
import { getTraders } from './traders';
import { getInventorySummary } from './inventory-summary';
import type { OpnskinTransaction, PendingAction } from '../utils/types';
import { type EligibilityReading } from '../steam/trade-eligibility';
import { ACCOUNT_READING_KEY } from './trade-status';
import { getCachedSteamSession } from '../steam/access-token';
import { browserSteamId, getMarketChange, getValueHistory, getValueSnapshot, recordValue, refreshInventoryValue, type MarketChange, type ValueNote } from './value-recorder';

/** One game's value as the extension noted it (CP_GET_VALUE). */
export interface LocalValue {
  inventory: InventoryValueSnapshot | null;
  /** The inventory's value as noted by the extension, oldest first (the wallet curve). */
  history: ValueNote[];
  /** Market move over 30 days on the items held now (buys and sales left out). */
  marketChange: MarketChange | null;
}

async function localValue(steamId: string | null, appId?: number): Promise<LocalValue> {
  const [inventory, history, marketChange] = await Promise.all([getValueSnapshot(steamId, appId), getValueHistory(steamId, appId), getMarketChange(steamId, appId)]);
  return { inventory, history, marketChange };
}

/** The value fields are CS2's; the other games' are asked with CP_GET_VALUE. */
export interface PopupState extends LocalValue {
  authed: boolean;
  user: {
    name: string | null;
    avatar: string | null;
    steamId: string | null;
    email: string | null;
    emailVerified: boolean;
  } | null;
  steam: { steamId: string | null; checkedAt: number | null };
  actions: PendingAction[];
  escrow: OpnskinTransaction[];
  settings: Awaited<ReturnType<typeof getSettings>>;
  currency: { currency: string; rate: number };
  /** Last reading of whether Steam lets this account trade (no Steam Guard, no trade). */
  trade: (EligibilityReading & { at: number }) | null;
  /** Latest sales paid out to the seller, newest first. */
  recent: OpnskinTransaction[];
  /** Sales paid out this calendar month: count and amount (listing prices, EUR). */
  monthSales: { count: number; total: number };
}

async function popupState(): Promise<PopupState> {
  const [settings, tokenStore, currency, tradeStore, browserId] = await Promise.all([
    getSettings(),
    getCachedSteamSession(),
    getDisplayCurrency(),
    chrome.storage.local.get(ACCOUNT_READING_KEY),
    browserSteamId(),
  ]);
  const trade = (tradeStore[ACCOUNT_READING_KEY] as PopupState['trade'] | undefined) ?? null;
  const steam = { steamId: browserId ?? tokenStore.steamId, checkedAt: tokenStore.updatedAt };
  const { inventory, history, marketChange } = await localValue(steam.steamId);

  let me: Awaited<ReturnType<typeof getMe>> | null = null;
  try {
    me = await getMe();
  } catch {
    me = null;
  }
  if (!me?.loggedIn) {
    return { authed: false, user: null, steam, actions: [], escrow: [], inventory, history, marketChange, settings, currency, trade, recent: [], monthSales: { count: 0, total: 0 } };
  }

  let transactions: OpnskinTransaction[] = [];
  try {
    transactions = await getTransactions();
  } catch {
    transactions = [];
  }
  const actions: PendingAction[] = [];
  const escrow: OpnskinTransaction[] = [];
  const recent = transactions
    .filter((tx) => tx.isSeller && tx.status === 'COMPLETED')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 5);
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
  const monthSold = transactions.filter(
    (tx) => tx.isSeller && tx.status === 'COMPLETED' && new Date(tx.createdAt).getTime() >= monthStart,
  );
  const monthSales = { count: monthSold.length, total: monthSold.reduce((s, tx) => s + (tx.offer?.price ?? 0), 0) };
  for (const tx of transactions) {
    // A sale waiting for the seller's yes: the first thing to do, shown first.
    if (tx.status === 'PENDING' && tx.isSeller) actions.unshift({ transaction: tx, action: 'accept_sale' });
    if (tx.status === 'ACCEPTED' && tx.isSeller) actions.push({ transaction: tx, action: 'send_trade' });
    if (tx.status === 'TRADE_SENT' && tx.isBuyer) actions.push({ transaction: tx, action: 'accept_trade' });
    if (tx.status === 'IN_ESCROW') escrow.push(tx);
  }
  escrow.sort((a, b) => (a.escrowUntil ?? '').localeCompare(b.escrowUntil ?? ''));

  return {
    authed: true,
    user: {
      name: me.user?.name ?? null,
      avatar: me.user?.avatar ?? null,
      steamId: me.user?.steamId ?? null,
      email: me.user?.email ?? null,
      emailVerified: !!me.user?.emailVerified,
    },
    steam,
    actions,
    escrow,
    inventory,
    history,
    marketChange,
    settings,
    currency,
    trade,
    recent,
    monthSales,
  };
}

export async function handleCompanionMessage(message: CompanionMessage): Promise<unknown> {
  switch (message.type) {
    case 'CP_GET_PRICES':
      return getPrices(Number(message.appId), Array.isArray(message.names) ? message.names.slice(0, 5000) : []);
    case 'CP_GET_SETTINGS':
      return getSettings();
    case 'CP_SET_SETTINGS':
      return updateSettings(message.patch ?? {});
    case 'CP_REPORT_INVENTORY_VALUE':
      await recordValue(message.snapshot);
      return { success: true };
    case 'CP_REFRESH_INVENTORY_VALUE':
      return { success: true, ...(await refreshInventoryValue(true, message.appId)) };
    case 'CP_GET_VALUE':
      return localValue((await browserSteamId()) ?? (await getCachedSteamSession()).steamId, Number(message.appId));
    case 'CP_CLASS_MAP_ADD':
      await addClassMap(Number(message.appId), message.entries ?? {});
      return { success: true };
    case 'CP_CLASS_MAP_GET':
      return getClassMap(Number(message.appId), message.classKeys ?? []);
    case 'CP_GET_POPUP_STATE':
      return popupState();
    case 'CP_GET_CURRENCY':
      return getDisplayCurrency();
    case 'CP_GET_HISTORY':
      return getHistory(Number(message.appId), String(message.name), message.period ?? '30d');
    case 'CP_GET_INVENTORY_SUMMARY': {
      const settings = await getSettings();
      return getInventorySummary(String(message.steamId), Number(message.appId), settings.priceSource);
    }
    case 'CP_GET_TRADERS':
      return getTraders(Array.isArray(message.steamIds) ? message.steamIds.slice(0, 100) : []);
    case 'CP_GET_ASSET_INFO':
      return getAssetInfo(Number(message.appId), String(message.steamId), Array.isArray(message.assetIds) ? message.assetIds.slice(0, 3000) : []);
    default:
      return { success: false, error: 'Unknown companion message' };
  }
}
