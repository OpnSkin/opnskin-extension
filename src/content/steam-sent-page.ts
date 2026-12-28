/**
 * Injected on the Sent Offers LIST page (page context). Steam does NOT embed trade_offer_state
 * in the list HTML. State is shown by .tradeoffer_items_banner content:
 * "Awaiting Mobile Confirmation" = 9, "Trade Offer Canceled" = 6, else = 2 (Active).
 */
(function () {
  function startPolling(txId: string, offerId: string) {
    if (!txId || !offerId) return;

    /** List page: get state from the offer block. Steam uses banner text, not trade_offer_state. */
    function getStateFromListHtml(html: string, offerId: string): number | null {
      const blockStart = html.indexOf(`tradeofferid_${offerId}`);
      if (blockStart === -1) return null;
      const chunk = html.slice(blockStart, blockStart + 2500).toLowerCase();
      if (/awaiting\s+(mobile|email)\s+confirmation|en attente|confirmation\s+(mobile|e-?mail)/i.test(chunk)) return 9;
      if (/trade\s+offer\s+canceled|trade\s+cancelled|trade\s+offer\s+cancelled|annulé/i.test(chunk)) return 6;
      if (/trade\s+accepted/i.test(chunk)) return 3;
      return 2;
    }

    const maxAttempts = 80; // ~20 min at 15s
    const POLL_INTERVAL_MS = 15000; // 15s — avoid Steam 429 (Too Many Requests)
    let attempts = 0;
    const listUrl = window.location.href;

    function poll() {
      attempts++;
      if (attempts > maxAttempts) {
        window.postMessage({ type: 'OPNSKIN_OFFER_POLL_TIMEOUT', transactionId: txId, tradeOfferId: offerId }, '*');
        return;
      }
      fetch(listUrl, { credentials: 'include' })
        .then((r) => {
          if (r.status === 429) {
            return null;
          }
          return r.text();
        })
        .then((html) => {
          if (html === null) {
            setTimeout(poll, POLL_INTERVAL_MS * 2);
            return;
          }
          const state = getStateFromListHtml(html, offerId);
          if (state === 2 || state === 3) {
            window.postMessage({ type: 'OPNSKIN_OFFER_ACTIVE', transactionId: txId, tradeOfferId: offerId }, '*');
            return;
          }
          if (state === 6) {
            window.postMessage({ type: 'OPNSKIN_OFFER_CANCELLED', transactionId: txId, tradeOfferId: offerId }, '*');
            return;
          }
          if (state === 9) {
            setTimeout(poll, POLL_INTERVAL_MS);
            return;
          }
          setTimeout(poll, POLL_INTERVAL_MS);
        })
        .catch(() => setTimeout(poll, POLL_INTERVAL_MS));
    }

    setTimeout(poll, 5000);
  }

  document.addEventListener('opnskin-start-sent-poll', ((e: CustomEvent) => {
    const { transactionId, tradeOfferId } = (e && e.detail) || {};
    if (transactionId && tradeOfferId) startPolling(transactionId, tradeOfferId);
  }) as EventListener);
})();
