// Content script on seller's Sent Offers page.
// When opened with ?opnskin_tx= & opnskin_offer= : poll Steam API for trade state,
// confirm when Active/Accepted. No DOM scraping — fully API-based.
// Otherwise: detect active OPNSKIN trades from pending actions and confirm.
import { showBanner } from '../utils/banner';
export {};

const urlParams = new URLSearchParams(window.location.search);
const opnskinTxFromUrl = urlParams.get('opnskin_tx');
const opnskinOfferFromUrl = urlParams.get('opnskin_offer');

if (opnskinTxFromUrl && opnskinOfferFromUrl) {
  console.log(`[OPNSKIN] Sent page: waiting for offer #${opnskinOfferFromUrl} (tx ${opnskinTxFromUrl})`);
  pollTradeStateViaApi(opnskinTxFromUrl, opnskinOfferFromUrl);
} else {
  init();
}

async function init() {
  const response = await chrome.runtime.sendMessage({
    type: 'GET_PENDING_ACTIONS',
  });

  if (!response?.success || !response.actions?.length) {
    console.log('[OPNSKIN] No pending send actions');
    return;
  }

  const sendActions = response.actions.filter(
    (a: any) => a.action === 'send_trade'
  );

  if (sendActions.length === 0) {
    console.log('[OPNSKIN] No trades pending send confirmation');
    return;
  }

  console.log(`[OPNSKIN] ${sendActions.length} trade(s) to verify on sent offers page`);
  await sleep(1000);

  for (const action of sendActions) {
    await checkSentOffer(action);
  }
}

/**
 * Poll trade offer state via Steam API (through background script).
 * Runs every 15s. Completely independent of DOM / other extensions.
 */
function pollTradeStateViaApi(transactionId: string, tradeOfferId: string) {
  showBanner(
    chrome.i18n.getMessage('waitingSteamGuardConfirm') || 'Confirm on Steam Guard. The extension will detect when done.',
    'info'
  );

  const POLL_MS = 15_000;
  const MAX_ATTEMPTS = 80; // ~20 min
  let attempts = 0;
  let confirmed = false;

  function check() {
    if (confirmed) return;
    attempts++;

    if (attempts > MAX_ATTEMPTS) {
      showBanner(
        chrome.i18n.getMessage('offerTimeout') || 'Timeout. Confirm on Steam Guard then refresh.',
        'error'
      );
      return;
    }

    chrome.runtime.sendMessage(
      { type: 'CHECK_TRADE_OFFER_STATE', payload: { tradeOfferId } },
      (resp: any) => {
        if (confirmed) return;

        if (!resp?.success) {
          console.warn(`[OPNSKIN] API check failed: ${resp?.error}, retrying`);
          setTimeout(check, POLL_MS);
          return;
        }

        const state = resp.state;
        console.log(`[OPNSKIN] API: offer #${tradeOfferId} state=${state} (attempt ${attempts})`);

        // 9 = CreatedNeedsConfirmation → keep waiting
        if (state === 9) {
          setTimeout(check, POLL_MS);
          return;
        }

        // 2 = Active, 3 = Accepted, 11 = InEscrow → confirmed
        if (state === 2 || state === 3 || state === 11) {
          confirmed = true;
          console.log(`[OPNSKIN] Offer #${tradeOfferId} confirmed (state=${state})`);
          showBanner(chrome.i18n.getMessage('offerSent') || 'Offer sent! Confirming...', 'success');
          chrome.runtime.sendMessage(
            {
              type: 'TRADE_OFFER_SENT',
              payload: { transactionId, steamTradeOfferId: tradeOfferId },
            },
            (confirmResp: any) => {
              if (confirmResp?.success) {
                showBanner(
                  chrome.i18n.getMessage('tradeConfirmedWaiting') || 'Trade confirmed. Waiting for buyer.',
                  'success'
                );
              } else {
                showBanner(
                  chrome.i18n.getMessage('confirmationError', [confirmResp?.error || 'Error']) || `Error: ${confirmResp?.error}`,
                  'error'
                );
              }
            }
          );
          return;
        }

        // 6 = Canceled, 7 = Declined, 10 = CanceledBySecondFactor
        if (state === 6 || state === 7 || state === 10) {
          confirmed = true;
          showBanner('Trade cancelled or declined.', 'error');
          return;
        }

        // Unknown state — keep polling
        setTimeout(check, POLL_MS);
      }
    );
  }

  // First check after 5s
  setTimeout(check, 5_000);
}

async function checkSentOffer(action: any) {
  const tx = action.transaction;
  const offerId = tx.steamTradeOfferId;
  const itemName = tx.offer.item.name;

  if (!offerId) {
    console.log(`[OPNSKIN] No steamTradeOfferId for "${itemName}", skipping API check`);
    return;
  }

  console.log(`[OPNSKIN] Checking sent offer state for "${itemName}" (offer #${offerId})`);

  const resp: any = await new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: 'CHECK_TRADE_OFFER_STATE', payload: { tradeOfferId: offerId } },
      resolve
    );
  });

  if (!resp?.success) {
    console.warn(`[OPNSKIN] API check failed for offer #${offerId}: ${resp?.error}`);
    return;
  }

  const state = resp.state;
  // Active (2) or Accepted (3) = trade was sent and confirmed
  if (state === 2 || state === 3 || state === 11) {
    console.log(`[OPNSKIN] Offer #${offerId} for "${itemName}" is state=${state}, confirming`);
    showBanner(
      chrome.i18n.getMessage('tradeSentSuccess', [itemName]) || `Trade "${itemName}" sent! Confirming...`,
      'success'
    );

    chrome.runtime.sendMessage(
      {
        type: 'TRADE_OFFER_SENT',
        payload: { transactionId: tx.id, steamTradeOfferId: offerId },
      },
      (confirmResp: any) => {
        if (confirmResp?.success) {
          showBanner(chrome.i18n.getMessage('tradeConfirmedWaiting') || 'Trade confirmed. Waiting for buyer.', 'success');
        } else {
          showBanner(chrome.i18n.getMessage('confirmationError', [confirmResp?.error || 'Error']) || `Error: ${confirmResp?.error}`, 'error');
        }
      }
    );
  } else {
    console.log(`[OPNSKIN] Offer #${offerId} for "${itemName}" state=${state}, not confirmed yet`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
