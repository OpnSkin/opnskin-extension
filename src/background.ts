import { LOGIN_WINDOW_KEY, loginResultOf } from './steam/opnskin-login';
import { errorMessage } from './utils/errors';
import { SITE_TAB_PATTERNS } from './config';
import { openMarketSales } from './markets/open-sales';
import {
  actionsFromTransactions,
  getTransactions,
  confirmReceipt,
  reportRollback,
  isAuthenticated,
} from './api/opnskin-client';
import { processCancelTrade } from './steam/auto-cancel';
import { purchaseDeliveredBy } from './steam/accept-check';
import { fetchTradeOfferState } from './steam/trade-offer';
import { confirmSentOrWithdraw } from './steam/confirm-sent';
import { PendingAction, ExtensionMessage } from './utils/types';
import { initSentry, captureError, captureMessage } from './utils/sentry';
import { getAccessToken, hasLoginAccess } from './steam/access-token';
import { checkMonitoredTrades, addTradeToMonitor, getMonitoredTrades } from './steam/trade-monitor';
import { fetchAndSyncInventory } from './steam/inventory-fetcher';
import { checkPendingVerifications } from './steam/escrow-verifier';
import { checkTradeEligibility } from './steam/trade-eligibility';
import { handleCompanionMessage } from './core/companion-handler';
import {
  storePendingAccept,
  getPendingAccept,
  storeAcceptedTradeId,
  takePendingAcceptForTrade,
} from './steam/pending-accept';
import { isSupportedApp, type CompanionMessage } from './core/messages';
import { sweepListings } from './core/auto-delist';
import { syncTradeUrl } from './core/trade-url-sync';
import { notifyTradeEvents, listenNotificationClicks, markAllSeen } from './core/notify';
import { watchSteamSession } from './core/steam-session';
import { refreshInventoryValue } from './core/value-recorder';
import { pushSnapshot } from './core/value-sync';
import { HISTORY_ALARM, importHistory, importHistoryWhenDue, runHistoryJobs } from './core/history-import';
import { reversedTrades } from './core/reversed-trades';
import { followedGames } from './core/shown-game';
import { elsewhereOnly, sweepCrossListings } from './markets/crosslist';
import { OPNSKIN_BASE_URL } from './api/opnskin-client';

const ALARM_NAME = 'opnskin-poll';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let currentActions: PendingAction[] = [];

chrome.runtime.onInstalled.addListener(() => {
  initSentry('background');
  console.log('[OPNSKIN] Extension installed');
  // One-time Sentry verify: send a message so you see an event in the dashboard
  captureMessage('Extension installed / updated', 'info');
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 3 }); // 3 min — proven polling interval, avoids Steam 429
  pollActions();
  autoMonitorBuyerTrades();
  injectIntoOpenOpnskinTabs(); // Detection works without hard refresh after install
});

/**
 * MV3 doesn't auto-inject content scripts into tabs that were already open
 * when the extension is installed/updated. Without this, a user who installs
 * the extension during onboarding has to refresh opnskin.com before the
 * "I installed it" check can detect the extension. We use chrome.scripting
 * to inject opnskin-site.js into matching open tabs as soon as the extension
 * starts.
 */
function injectIntoOpenOpnskinTabs() {
  if (!chrome.scripting?.executeScript) return;
  const matches = SITE_TAB_PATTERNS;
  chrome.tabs.query({ url: matches }, (tabs) => {
    for (const tab of tabs) {
      if (typeof tab.id !== 'number') continue;
      chrome.scripting
        .executeScript({
          target: { tabId: tab.id },
          files: ['content/opnskin-site.js'],
        })
        .catch(() => {
          // Tab may have navigated away or been closed — ignore.
        });
    }
  });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === HISTORY_ALARM) runHistoryJobs().catch(() => {});
  if (alarm.name === ALARM_NAME) {
    pollActions();
    autoMonitorBuyerTrades(); // Independent buyer-side witness — cross-checks seller detection & catches rollback
    checkMonitoredTrades(); // Dual channel: Trade Offers + Trade History (escrow monitoring)
    checkPendingVerifications(); // Escrow verification: checks IN_ESCROW (expired) + PENDING_VERIFICATION txs
    checkTradeEligibility(); // No Steam Guard, no trade: reads Steam's trade page when a reading is due
    sweepListings(); // Auto-delist: an item that left in a non-OpnSkin trade comes off the marketplace
    syncTradeUrl(); // Trade link follows Steam (at most every 6h)
    keepCurves().catch(() => {}); // The wallet curves: each game's value and contents, every 30 min at most
    sweepCrossListings().catch(() => {}); // Cross-listing: sold anywhere, off everywhere else (the sites the seller connected, OpnSkin)
  }
});

/** One game after the other: they share Steam's rate limit. */
async function keepCurves(): Promise<void> {
  for (const appId of await followedGames()) {
    await refreshInventoryValue(false, appId);
    await pushSnapshot(false, appId).catch(() => {});
    await importHistoryWhenDue(appId).catch(() => {});
  }
}

// ── Side panel ──────────────────────────────────────────────────────────────
// The toolbar button opens the side panel (Chrome) or the sidebar (Firefox)
// instead of a popup: the panel stays open while the user moves between Steam
// and OpnSkin tabs, and has room to sell from.
function setupPanelOpening() {
  const sidePanel = (chrome as any).sidePanel;
  if (sidePanel?.setPanelBehavior) {
    sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
    return;
  }
  const sidebar = (globalThis as any).browser?.sidebarAction;
  if (sidebar?.toggle) {
    // Firefox: must be called synchronously from the click to count as a user gesture.
    chrome.action.onClicked.addListener(() => {
      sidebar.toggle();
    });
  }
}
setupPanelOpening();
// The Steam account signed in to the browser: a switch drops the previous account's data.
watchSteamSession();

// Notifications are optional: listen at start, and as soon as the user grants them.
listenNotificationClicks();
chrome.permissions.onAdded.addListener((p) => {
  if (p.permissions?.includes('notifications')) {
    listenNotificationClicks();
    // Switching them on must not replay every trade already there.
    getTransactions().then(markAllSeen).catch(() => {});
  }
});

/** After a sign-in: trades to watch, the trade link, then the panel reloads its state. */
function onSignedIn(): void {
  pollActions();
  // Right after sign-in, so a first listing does not stop at "add your trade link".
  syncTradeUrl(true).finally(() => chrome.runtime.sendMessage({ type: 'SP_AUTH_CHANGED' }).catch(() => {}));
}

/**
 * The small Steam window of a sign-in from the panel (steam/opnskin-login.ts)
 * reaching opnskin.com: closed as soon as the address is known, before the page
 * shows, and the panel is told how it ended. On any other tab only
 * /extension/connected is closed: a login error on the site stays readable.
 */
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (!info.url) return;
  const result = loginResultOf(info.url);
  if (!result) return;
  const { [LOGIN_WINDOW_KEY]: ours } = await chrome.storage.session.get(LOGIN_WINDOW_KEY);
  if (tab.windowId !== ours && new URL(info.url).pathname === '/login') return;
  if (result === 'ok') onSignedIn();
  await chrome.runtime.sendMessage({ type: 'SP_LOGIN_RESULT', result }).catch(() => {});
  chrome.tabs.remove(tabId).catch(() => {});
});

/**
 * Ensures the buyer's extension is actively watching every trade where they're
 * awaiting the seller's Steam offer — independently of whether the buyer has
 * ever opened a Steam page.
 *
 * Why: historically, monitoring on the buyer side only started when the buyer
 * visited steamcommunity.com. If the buyer accepted via the Steam mobile app
 * and came back to OpnSkin without ever hitting the web client, we had no
 * buyer-side witness for the trade state. Meanwhile the seller's extension
 * was polling — so we were relying on a single witness. This function gives
 * us a second, independent JWT-signed observer running off the buyer's own
 * Steam session.
 *
 * Scope: TRADE_SENT and IN_ESCROW with a known steamTradeOfferId. The
 * `addTradeToMonitor` helper dedupes by transactionId, so calling this every
 * tick is cheap. IN_ESCROW is also covered so that a rollback detected via
 * GetTradeHistory reaches the backend from both sides.
 */
async function autoMonitorBuyerTrades() {
  try {
    const authed = await isAuthenticated();
    if (!authed) return;
    const transactions = await getTransactions();
    if (!transactions.length) return;

    const alreadyMonitored = new Set(
      (await getMonitoredTrades()).map((t) => t.transactionId),
    );

    // Buyer-facing statuses where a live Steam witness still matters. Before
    // TRADE_SENT we have nothing to watch (no tradeOfferId yet); after
    // IN_ESCROW the trade is already settled from Steam's POV.
    const WATCHABLE = new Set(['TRADE_SENT', 'IN_ESCROW']);

    let added = 0;
    for (const tx of transactions) {
      if (!tx.isBuyer) continue;
      if (!WATCHABLE.has(tx.status)) continue;
      if (!tx.steamTradeOfferId) continue;
      if (alreadyMonitored.has(tx.id)) continue;

      await addTradeToMonitor({
        transactionId: tx.id,
        tradeOfferId: tx.steamTradeOfferId,
        role: 'buyer',
        startedAt: tx.tradeSentAt ? new Date(tx.tradeSentAt).getTime() : Date.now(),
      });
      added++;
    }
    if (added > 0) {
      console.log(`[OPNSKIN] Auto-enrolled ${added} buyer trade(s) into background monitoring`);
    }
  } catch (err) {
    console.error('[OPNSKIN] autoMonitorBuyerTrades error:', err);
    captureError(err, { context: 'autoMonitorBuyerTrades' });
  }
}

async function pollActions() {
  try {
    const authed = await isAuthenticated();
    if (!authed) {
      console.log('[OPNSKIN] Not authenticated on opnskin.com');
      currentActions = [];
      return;
    }

    const transactions = await getTransactions();
    const allActions = actionsFromTransactions(transactions);
    notifyTradeEvents(transactions).catch(() => {});

    // 'cancel_trade' is a silent system action — the seller doesn't see a
    // badge or popup for it, and we execute it inline here. Other actions
    // stay user-facing and drive the badge counter.
    const cancelActions = allActions.filter((a) => a.action === 'cancel_trade');
    currentActions = allActions.filter((a) => a.action !== 'cancel_trade');

    console.log(
      `[OPNSKIN] ${currentActions.length} user action(s), ${cancelActions.length} cancel(s) to process`,
    );

    // Update badge with user-facing count only.
    const count = currentActions.length;
    chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
    chrome.action.setBadgeBackgroundColor({ color: '#e94560' });

    // One cancel per Steam offer, not per transaction: a bundle's items share
    // a single offer. Cancelling it once per item raced the calls against
    // each other, and every call after the first saw an offer no longer
    // active, took it for a late acceptance and left that item in TRADE_SENT.
    // Offers are cancelled in parallel — each call is bounded by the 10s
    // AbortSignal in cancelOutgoingTradeOffer.
    const byOffer = new Map<string, PendingAction[]>();
    for (const action of cancelActions) {
      const offerId = action.transaction.steamTradeOfferId;
      if (!offerId) continue;
      byOffer.set(offerId, [...(byOffer.get(offerId) ?? []), action]);
    }
    if (byOffer.size > 0) {
      await Promise.allSettled(
        Array.from(byOffer, ([offerId, actions]) => processCancelTrade(offerId, actions)),
      );
    }
  } catch (err) {
    console.error('[OPNSKIN] Poll error:', err);
    captureError(err, { context: 'pollActions' });
  }
}

// Note: checkPendingMonitors logic (HTML scraping) was moved/upgraded to steam/trade-monitor.ts

function safeSendResponse(sendResponse: (response: unknown) => void, response: unknown) {
  try {
    sendResponse(response);
  } catch (_) {
    // Port may be closed if tab navigated/closed
  }
}

// Handle messages from opnskin.com (externally_connectable)
chrome.runtime.onMessageExternal.addListener(
  (message, sender, sendResponse) => {
    if (message?.type === 'OPNSKIN_PING') {
      sendResponse({ installed: true, version: chrome.runtime.getManifest().version });
    } else if (message?.type === 'OPNSKIN_START_MONITOR') {
      // OPNSKIN website explicitly asks extension to start monitoring via Steam API (Mission 2)
      const { transactionId, tradeOfferId, role } = message.payload || {};
      // A page can send anything here: only well-formed ids and a known role
      // reach the monitor (the server still checks the transaction is theirs).
      const wellFormed =
        typeof transactionId === 'string' && UUID_RE.test(transactionId) &&
        (role === 'buyer' || role === 'seller') &&
        (tradeOfferId === undefined || (typeof tradeOfferId === 'string' && /^\d{1,20}$/.test(tradeOfferId)));
      if (!wellFormed) {
        sendResponse({ success: false, error: 'Invalid parameters' });
        return true;
      }
      if (transactionId && role) {
        // OpnSkin front-end tells us to monitor. 
        // Best effort: we may not have the offerId yet for buyer, so we can wait until backend provides it.
        // But if we have it, we start.
        if (tradeOfferId) {
          addTradeToMonitor({
            transactionId,
            tradeOfferId,
            role,
            startedAt: Date.now(),
          }).then(() => sendResponse({ success: true }));
          return true; // Keep channel open
        }
      }
      sendResponse({ success: false, error: 'Missing parameters' });
    }
    return true;
  }
);

chrome.runtime.onMessage.addListener(
  (message: ExtensionMessage, _sender, sendResponse) => {
    // Companion (prices, settings, popup state) messages are routed to their
    // own handler so the trade assistant switch below stays untouched.
    if (typeof message?.type === 'string' && message.type.startsWith('CP_')) {
      handleCompanionMessage(message as unknown as CompanionMessage)
        .then((result) => safeSendResponse(sendResponse, result))
        .catch((err: unknown) => {
          captureError(err, { context: 'companionHandler', type: message.type });
          safeSendResponse(sendResponse, { success: false, error: errorMessage(err) });
        });
      return true;
    }
    // From opnskin.com (content/opnskin-site.ts): whether automatic Steam
    // reconnection is on, and a small extension window to turn it on (a
    // permission is only granted from an extension page, on a click there).
    const siteType = (message as { type?: string })?.type;
    if (siteType === 'SITE_EXT_STATUS') {
      // steamOk: the browser's Steam session gives a token (the cached one when fresh).
      Promise.all([hasLoginAccess(), getAccessToken().then(() => true, () => false)])
        .then(([autoLogin, steamOk]) => safeSendResponse(sendResponse, { autoLogin, steamOk, version: chrome.runtime.getManifest().version }))
        .catch(() => safeSendResponse(sendResponse, { autoLogin: false, steamOk: false }));
      return true;
    }
    if (siteType === 'SP_SIGNED_IN') {
      onSignedIn();
      return false;
    }
    if (siteType === 'SITE_OPEN_AUTOLOGIN') {
      chrome.windows
        .create({ url: chrome.runtime.getURL('sidepanel/sidepanel.html?autologin=1'), type: 'popup', width: 420, height: 520 })
        .then(() => safeSendResponse(sendResponse, { ok: true }))
        .catch(() => safeSendResponse(sendResponse, { ok: false }));
      return true;
    }
    (async () => {
      try {
        switch (message.type) {
          case 'FETCH_ACCESS_TOKEN': {
            // Mission 1: Triggered by content scripts to aggressively wake up caching
            console.log('[OPNSKIN] FETCH_ACCESS_TOKEN received. Pre-fetching JWT');
            try {
              const token = await getAccessToken();
              safeSendResponse(sendResponse, { success: true, steamId: token.steamId });
            } catch (err) {
              safeSendResponse(sendResponse, { success: false, error: errorMessage(err) });
            }
            break;
          }

          case 'START_TRADE_MONITOR': {
            // Mission 2: Start API polling for a specific trade (e.g. after Make Offer XHR)
            const { transactionId, tradeOfferId, role } = message.payload;
            if (transactionId && tradeOfferId && role) {
              await addTradeToMonitor({
                transactionId,
                tradeOfferId,
                role,
                startedAt: Date.now(),
              });
              safeSendResponse(sendResponse, { success: true });
            } else {
              safeSendResponse(sendResponse, { success: false, error: 'Missing monitor params' });
            }
            break;
          }

          case 'SP_REVERSED_TRADES': {
            // Trades Steam undid: neither sales nor purchases. Stays in this browser.
            safeSendResponse(sendResponse, { success: true, trades: await reversedTrades().catch(() => []) });
            break;
          }

          case 'SP_READ_HISTORY': {
            // The panel shows this game: read its Steam history now, here, so the panel can be closed.
            const { appId } = message as ExtensionMessage & { appId?: number };
            if (isSupportedApp(Number(appId))) importHistory(Number(appId)).catch(() => {});
            safeSendResponse(sendResponse, { success: true });
            break;
          }

          case 'SP_SWEEP_LISTINGS': {
            const delisted = await sweepListings();
            safeSendResponse(sendResponse, { success: true, delisted });
            break;
          }

          case 'SP_ELSEWHERE_ONLY': {
            // Listings on the other sites whose item is not on OpnSkin (keys stay here).
            const items = await elsewhereOnly().catch(() => null);
            safeSendResponse(sendResponse, { success: !!items, items: items ?? [] });
            break;
          }

          case 'SP_MARKET_SALES': {
            // Sales underway on the other sites, for the trades list (keys stay here).
            const r = await openMarketSales().catch(() => null);
            safeSendResponse(sendResponse, { success: !!r, ...(r ?? { sales: [], failed: [] }) });
            break;
          }

          case 'SP_SWEEP_CROSSLIST': {
            // Listings opened: read back the other sites now, not at the next 3-minute tick.
            const handled = await sweepCrossListings().catch(() => 0);
            safeSendResponse(sendResponse, { success: true, handled });
            break;
          }

          case 'GET_PENDING_ACTIONS': {
            safeSendResponse(sendResponse, { success: true, actions: currentActions });
            break;
          }

          // Trade creation page captured the tradeofferid — we should monitor it
          case 'TRADE_OFFER_CREATED': {
            const { transactionId, tradeOfferId, needsMobileConfirmation } =
              message.payload;
            console.log(
              `[OPNSKIN] Trade #${tradeOfferId} created for tx ${transactionId}, mobile=${needsMobileConfirmation}`
            );

            if (needsMobileConfirmation) {
              await addTradeToMonitor({
                transactionId,
                tradeOfferId,
                role: 'seller',
                startedAt: Date.now(),
              });
              console.log('[OPNSKIN] Started Steam API monitor for seller');
              safeSendResponse(sendResponse, { success: true, monitoring: true });
            } else {
              const result = await confirmSentOrWithdraw(transactionId, tradeOfferId);
              safeSendResponse(sendResponse, { success: result.success });
            }
            break;
          }

          // Fallback: direct confirm from sent offers page or manual
          case 'TRADE_OFFER_SENT': {
            const { transactionId, steamTradeOfferId } = message.payload;
            console.log(
              `[OPNSKIN] Trade sent for tx ${transactionId}, steamTradeOfferId=${steamTradeOfferId}`
            );
            // It was manually sent, so we don't need to monitor its sent state anymore (but buyer needs to monitor if accepted)
            const result = await confirmSentOrWithdraw(transactionId, steamTradeOfferId);
            safeSendResponse(sendResponse, { success: result.success });
            break;
          }

          case 'TRADE_OFFER_ACCEPTED': {
            const { transactionId } = message.payload;
            console.log(
              `[OPNSKIN] Trade accepted for tx ${transactionId}, confirming receipt...`
            );
            const result = await confirmReceipt(transactionId);
            safeSendResponse(sendResponse, { success: result.success });
            break;
          }

          case 'STORE_PENDING_ACCEPT': {
            const payload = message.payload as { transactionId?: string; tradeOfferId?: string; itemName?: string };
            // No offer id, no entry: an acceptance that cannot be told apart
            // from the others is exactly what confirmed the wrong transaction.
            if (payload?.transactionId && payload.tradeOfferId) {
              await storePendingAccept({
                transactionId: payload.transactionId,
                tradeOfferId: payload.tradeOfferId,
                itemName: payload.itemName,
              });
            }
            safeSendResponse(sendResponse, { success: true });
            break;
          }

          case 'GET_PENDING_ACCEPT': {
            // Asked for by the offers list (stored) or by a link; either way
            // only an offer that passes purchaseDeliveredBy is accepted.
            const { tradeOfferId, fromLink } = (message.payload || {}) as { tradeOfferId?: string; fromLink?: boolean };
            const stored = tradeOfferId ? await getPendingAccept(tradeOfferId) : null;
            const purchase = tradeOfferId && (stored || fromLink) ? await purchaseDeliveredBy(tradeOfferId) : null;
            if (!tradeOfferId || !purchase) {
              safeSendResponse(sendResponse, { success: true, pending: null });
              break;
            }
            const pending = { transactionId: purchase.transactionId, tradeOfferId, itemName: purchase.itemName ?? undefined };
            await storePendingAccept(pending);
            safeSendResponse(sendResponse, { success: true, pending });
            break;
          }

          case 'STORE_TRADE_DATA': {
            const tradeData = message.payload as { tradeid?: string; tradeofferid?: string };
            if (tradeData?.tradeid && tradeData.tradeofferid) {
              await storeAcceptedTradeId(tradeData.tradeid, tradeData.tradeofferid);
              console.log(`[OPNSKIN] Stored trade data: tradeid=${tradeData.tradeid}, offer=${tradeData.tradeofferid}`);
            }
            safeSendResponse(sendResponse, { success: true });
            break;
          }

          case 'ON_RECEIPT_PAGE': {
            // Extract receipt data (tradeid + items with newAssetIds)
            const receiptPayload = message.payload as {
              tradeid?: string;
              receiptItems?: Array<{ assetid: string; classid: string; instanceid: string; name: string }>;
            } | undefined;

            const tradeid = receiptPayload?.tradeid;
            const pending = tradeid ? await takePendingAcceptForTrade(tradeid) : null;
            if (!pending) {
              safeSendResponse(sendResponse, { success: false, error: 'No pending accept for this trade' });
              break;
            }
            const txId = pending.transactionId;
            const receiptItems = receiptPayload?.receiptItems;

            if (receiptItems?.length) {
              console.log(`[OPNSKIN] Receipt: ${receiptItems.length} items received, tradeid=${tradeid}`);
            }

            const result = await confirmReceipt(txId, {
              tradeid,
              receiptItems: receiptItems?.length ? receiptItems : undefined,
            });
            safeSendResponse(sendResponse, { success: result.success });
            break;
          }

          case 'CHECK_TRADE_OFFER_STATE': {
            const { tradeOfferId } = message.payload || {};
            if (!tradeOfferId) {
              safeSendResponse(sendResponse, { success: false, error: 'Missing tradeOfferId' });
              break;
            }
            try {
              const state = await fetchTradeOfferState(tradeOfferId);
              safeSendResponse(sendResponse, { success: true, state });
            } catch (err) {
              safeSendResponse(sendResponse, { success: false, error: errorMessage(err) });
            }
            break;
          }

          case 'FORCE_INVENTORY':
          case 'SELL_SYNC_INVENTORY': {
            const msg = message as ExtensionMessage & { force?: boolean; appid?: string };
            const syncForce = !!msg.force || message.type === 'FORCE_INVENTORY';
            const syncAppid = typeof msg.appid === 'string' && msg.appid ? msg.appid : '730';
            console.log('[OPNSKIN] Sell inventory sync requested', { force: syncForce, appid: syncAppid });
            fetchAndSyncInventory(syncForce, syncAppid).then(() => {
              safeSendResponse(sendResponse, { success: true });
            }).catch(err => {
              safeSendResponse(sendResponse, { success: false, error: errorMessage(err) });
            });
            break;
          }

          default:
            safeSendResponse(sendResponse, { success: false, error: 'Unknown message type' });
        }
      } catch (err) {
        console.error('[OPNSKIN] Message handler error:', err);
        captureError(err, { context: 'messageHandler', type: message.type });
        safeSendResponse(sendResponse, { success: false, error: errorMessage(err) });
      }
    })();

    return true;
  }
);
