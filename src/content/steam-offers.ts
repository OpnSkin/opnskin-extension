// Content script on Steam trade offers list page (profiles/xxx/tradeoffers or /my/tradeoffers).
// 1) Finds matching OPNSKIN offer and can redirect to it to auto-accept.
// 2) Watches the list page until the trade is marked "Trade Accepted", then calls confirm-receipt.
import { showBanner } from '../utils/banner';
export {};

console.log('[OPNSKIN] Steam trade offers list page detected');
init();

async function init() {
  // Pre-fetch the JWT for background API checking
  chrome.runtime.sendMessage({ type: 'FETCH_ACCESS_TOKEN' });

  const response = await chrome.runtime.sendMessage({
    type: 'GET_PENDING_ACTIONS',
  });

  if (!response?.success || !response.actions?.length) {
    console.log('[OPNSKIN] No pending accept actions');
    return;
  }

  const acceptActions = response.actions.filter(
    (a: any) => a.action === 'accept_trade'
  );

  if (acceptActions.length === 0) {
    console.log('[OPNSKIN] No trades to accept');
    return;
  }

  console.log(`[OPNSKIN] ${acceptActions.length} trade(s) to accept, watching list until "Trade Accepted"`);

  // Watch the list page until we see "Trade Accepted" for a matching offer
  startTradeAcceptedWatcher(acceptActions);

  // Tell background to start background API polling for those we already know the offer ID
  for (const action of acceptActions) {
    if (action.transaction.steamTradeOfferId) {
      chrome.runtime.sendMessage({
        type: 'START_TRADE_MONITOR',
        payload: {
          transactionId: action.transaction.id,
          tradeOfferId: action.transaction.steamTradeOfferId,
          role: 'buyer',
        },
      });
    }
  }

  // Optionally redirect to the first matching offer to auto-accept
  for (const action of acceptActions) {
    const found = await findAndOpenOffer(action);
    if (found) break;
  }
}

// Poll the list page until an offer matching a pending action shows "Trade Accepted", then confirm-receipt
function startTradeAcceptedWatcher(acceptActions: any[]) {
  const pendingTxIds = new Set<string>(acceptActions.map((a: any) => a.transaction.id));
  let attempts = 0;
  const maxAttempts = 400; // ~20 min at 3s

  const interval = setInterval(async () => {
    attempts++;
    if (attempts > maxAttempts) {
      clearInterval(interval);
      return;
    }

    const offerElements = document.querySelectorAll('.tradeoffer');
    for (const offerEl of Array.from(offerElements)) {
      const fullText = (offerEl.textContent || '').toLowerCase();
      const isAccepted =
        fullText.includes('trade accepted') ||
        fullText.includes('acceptée') ||
        fullText.includes('offer accepted');

      if (!isAccepted) continue;

      for (const action of acceptActions) {
        if (!pendingTxIds.has(action.transaction.id)) continue;
        const itemName = action.transaction.offer.item.name;
        const knownOfferId = action.transaction.steamTradeOfferId;
        const elOfferId = extractTradeOfferId(offerEl);

        // Only the offer OpnSkin knows counts. A name match would take any
        // accepted offer carrying the same skin, from anyone.
        const foundMatch = !!knownOfferId && elOfferId === knownOfferId;
        if (!foundMatch) continue;

        console.log(`[OPNSKIN] List page: offer for "${itemName}" is Trade Accepted, confirming receipt`);
        clearInterval(interval);
        pendingTxIds.delete(action.transaction.id);
        showBanner(chrome.i18n.getMessage('tradeAccepted') || 'Trade accepted, confirming...', 'success');

        chrome.runtime.sendMessage(
          {
            type: 'TRADE_OFFER_ACCEPTED',
            payload: { transactionId: action.transaction.id },
          },
          (resp: any) => {
            if (resp?.success) {
              showBanner(chrome.i18n.getMessage('receiptConfirmed') || 'Receipt confirmed!', 'success');
            } else {
              showBanner(chrome.i18n.getMessage('error', [resp?.error || 'Error']) || `Error: ${resp?.error}`, 'error');
            }
          }
        );
        return;
      }
    }
  }, 3000);
}

async function findAndOpenOffer(action: any): Promise<boolean> {
  const tx = action.transaction;
  const itemName = tx.offer.item.name;
  const knownOfferId = tx.steamTradeOfferId;

  console.log(`[OPNSKIN] Looking for offer with item "${itemName}"${knownOfferId ? ` (steamTradeOfferId=${knownOfferId})` : ''}`);

  // Without the offer's id nothing is opened: an offer is never guessed from
  // the name of its items. The background finds it and gives OpnSkin its id.
  const offerElements = knownOfferId ? Array.from(document.querySelectorAll('.tradeoffer')) : [];

  for (const offerEl of offerElements) {
    const offerId = extractTradeOfferId(offerEl);
    if (offerId !== knownOfferId) continue;

    if (offerId) {
      console.log(`[OPNSKIN] Found matching offer #${offerId}, navigating to accept`);
      showBanner(chrome.i18n.getMessage('offerFound', [offerId]) || `Offer found (#${offerId}), redirecting...`, 'info');

      await storePendingAccept(offerId, tx.id, itemName);

      window.location.href = `https://steamcommunity.com/tradeoffer/${offerId}/`;
      return true;
    }
  }

  console.log(`[OPNSKIN] No matching offer found for "${itemName}", watching list until "Trade Accepted"`);
  showBanner(
    chrome.i18n.getMessage('offerNotFound', [itemName]) || `Offer for "${itemName}" not visible yet.`,
    'info'
  );
  return false;
}

/** Recorded by the background, the only context allowed to use session storage. */
async function storePendingAccept(tradeOfferId: string, transactionId: string, itemName: string): Promise<void> {
  await chrome.runtime
    .sendMessage({ type: 'STORE_PENDING_ACCEPT', payload: { tradeOfferId, transactionId, itemName } })
    .catch(() => {});
}

function extractTradeOfferId(offerEl: Element): string | null {
  const id = offerEl.id || '';
  const match = id.match(/tradeofferid_(\d+)/);
  if (match) return match[1];

  const dataId = offerEl.getAttribute('data-tradeoffer-id');
  if (dataId) return dataId;

  const links = offerEl.querySelectorAll('a[href*="/tradeoffer/"]');
  for (const link of Array.from(links)) {
    const href = (link as HTMLAnchorElement).href || '';
    const hrefMatch = href.match(/\/tradeoffer\/(\d+)/);
    if (hrefMatch) return hrefMatch[1];
  }

  const jsLinks = offerEl.querySelectorAll('a[href*="ShowTradeOffer"]');
  for (const link of Array.from(jsLinks)) {
    const href = (link as HTMLAnchorElement).getAttribute('href') || '';
    const jsMatch = href.match(/ShowTradeOffer\s*\(\s*['"]?(\d+)/);
    if (jsMatch) return jsMatch[1];
  }

  return null;
}
