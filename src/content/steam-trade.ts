// Content script (ISOLATED world) for Steam trade offer pages.
// Injects page-context script, listens for trade lifecycle events.
import { showBanner } from '../utils/banner';
export {};

const params = new URLSearchParams(window.location.search);
const opnskinTxId = params.get('opnskin_tx');
const opnskinItemName = params.get('opnskin_item');

if (opnskinTxId && opnskinItemName) {
  // Pre-fetch the JWT so it's ready when we need to monitor the trade
  chrome.runtime.sendMessage({ type: 'FETCH_ACCESS_TOKEN' });
  console.log(`[OPNSKIN] Trade page for tx ${opnskinTxId}, item: "${opnskinItemName}"`);
  // Initial banner is "Loading your inventory…" — the page script will swap it
  // to "Searching…" once the Steam inventory is actually populated. Without
  // this the seller sees "Searching…" hanging for up to 30s on a black empty
  // panel and assumes the extension is broken (was the #1 source of false
  // bug reports pre-v1.17).
  showBanner(
    chrome.i18n.getMessage('loadingInventory') || 'Loading your Steam inventory…',
    'info'
  );
  injectPageScript();
  listenForResults();
}

function injectPageScript() {
  const script = document.createElement('script');
  script.src = chrome.runtime.getURL('content/steam-trade-page.js');
  document.documentElement.appendChild(script);
}

function listenForResults() {
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;

    switch (data?.type) {
      case 'OPNSKIN_INVENTORY_LOADED':
        // Inventory finished loading → switch from "Loading…" to "Searching…"
        // The page script may still be looking for the specific item (name
        // match, lazy DOM render, etc.) so we don't claim success yet.
        showBanner(
          chrome.i18n.getMessage('searchingItem', [opnskinItemName ?? '']) || `Searching for "${opnskinItemName}"...`,
          'info'
        );
        break;

      case 'OPNSKIN_ITEM_SELECTED':
        console.log('[OPNSKIN] Item added to trade');
        showBanner(
          chrome.i18n.getMessage('itemAdded', [opnskinItemName ?? '']) || `"${opnskinItemName}" added. Click "Make Offer".`,
          'success'
        );
        break;

      case 'OPNSKIN_ITEM_NOT_FOUND':
        if (data.reason === 'assetid_not_in_inventory') {
          // The buyer paid for specific physical items (pinned assetids)
          // and at least one is no longer in the seller's inventory.
          // Steam reassigns assetids on transfer, so this typically means
          // the item was already traded away. We refuse to fall back to a
          // same-class item because float / pattern / stickers would not
          // match what the buyer paid for. For bulk (group) buys we refuse
          // the whole trade rather than partially filling it.
          const missing: string[] = Array.isArray(data.missing) ? data.missing : (data.targetAssetId ? [data.targetAssetId] : []);
          const msg = missing.length > 1
            ? `${missing.length} of the items the buyer paid for are no longer in your inventory (assetids: ${missing.join(', ')}). The trade cannot be auto-filled, please cancel the sale on OpnSkin.`
            : `The exact item the buyer paid for is no longer in your inventory (assetid ${missing[0] ?? 'unknown'}). The trade cannot be auto-filled, please cancel the sale on OpnSkin.`;
          showBanner(msg, 'error');
        } else {
          showBanner(
            chrome.i18n.getMessage('itemNotFound', [opnskinItemName ?? '']) || `"${opnskinItemName}" not found.`,
            'error'
          );
        }
        break;

      case 'OPNSKIN_TRADE_BLOCKED':
        // The XHR/fetch interceptor blocked an outgoing trade because the
        // payload did not contain one or more pinned assetIds —
        // bait-and-switch protection at the network layer.
        console.error('[OPNSKIN] Outgoing trade blocked:', data);
        {
          const missing: string[] = Array.isArray(data.missing)
            ? data.missing
            : (Array.isArray(data.expected) ? data.expected : (data.expected ? [data.expected] : []));
          const msg = missing.length > 1
            ? `Trade blocked: ${missing.length} expected items are missing from your offer. Expected assetids: ${missing.join(', ')}.`
            : `Trade blocked: the item you selected does not match what the buyer paid for. Expected assetid ${missing[0] ?? 'unknown'}.`;
          showBanner(msg, 'error');
        }
        break;

      case 'OPNSKIN_TRADE_CREATED': {
        const { tradeOfferId, needsMobileConfirmation } = data;
        console.log(`[OPNSKIN] Trade créé: #${tradeOfferId}, mobile=${needsMobileConfirmation}`);

        chrome.runtime.sendMessage(
          {
            type: 'TRADE_OFFER_CREATED',
            payload: {
              transactionId: opnskinTxId,
              tradeOfferId,
              needsMobileConfirmation,
            },
          },
          (response) => {
            if (response?.monitoring) {
              showBanner(
                `📱 Trade #${tradeOfferId} créé. Redirection vers « Offres envoyées », confirme sur Steam Guard.`,
                'info'
              );
              // Go to sent offers page so steam-sent.ts can detect when the offer is active
              const sentUrl = new URL('https://steamcommunity.com/my/tradeoffers/sent');
              sentUrl.searchParams.set('opnskin_tx', opnskinTxId ?? '');
              sentUrl.searchParams.set('opnskin_offer', tradeOfferId);
              window.location.href = sentUrl.toString();
            } else if (response?.success) {
              showBanner(
                chrome.i18n.getMessage('tradeSentConfirmed', [tradeOfferId]) || `Trade #${tradeOfferId} sent and confirmed!`,
                'success'
              );
            }
          }
        );
        break;
      }

      case 'OPNSKIN_TRADE_CONFIRMED': {
        const { tradeOfferId } = data;
        console.log(`[OPNSKIN] Steam Guard confirmé (page), trade #${tradeOfferId}`);
        showBanner(chrome.i18n.getMessage('tradeSent', [tradeOfferId]) || `Trade #${tradeOfferId} sent!`, 'success');
        chrome.runtime.sendMessage(
          {
            type: 'TRADE_OFFER_SENT',
            payload: { transactionId: opnskinTxId, steamTradeOfferId: tradeOfferId },
          },
          (response) => {
            if (response?.success) {
              showBanner(chrome.i18n.getMessage('tradeConfirmedWaiting') || 'Trade confirmed. Waiting for buyer.', 'success');
            } else {
              showBanner(chrome.i18n.getMessage('error', [response?.error || 'Error']) || `Error: ${response?.error}`, 'error');
            }
          }
        );
        break;
      }

      case 'OPNSKIN_TRADE_CANCELLED':
        showBanner(chrome.i18n.getMessage('tradeCancelled') || 'Trade cancelled on Steam.', 'error');
        break;
    }
  });
}

