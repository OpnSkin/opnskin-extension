// Runs in MAIN world on /tradeoffer/XXXXX/ pages.
// 1) Intercepts XHR/fetch for Steam's accept request (language-agnostic).
// 2) Calls Steam's native ConfirmTradeOffer / AcceptTradeOffer JS functions.

(function () {
  const w = window as any;
  const match = window.location.pathname.match(/\/tradeoffer\/(\d+)/);
  if (!match) return;

  const offerId = match[1];
  console.log(`[OPNSKIN-PAGE] Accept page for offer #${offerId}`);

  // --- Intercept accept request (reliable, works in any language) ---
  let acceptNotified = false;
  function notifyAcceptIfNeeded() {
    if (acceptNotified) return;
    acceptNotified = true;
    window.postMessage({ type: 'OPNSKIN_TRADE_ACCEPTED' }, '*');
    console.log('[OPNSKIN-PAGE] Accept request detected');
  }

  function tryForwardTradeData(responseText: string) {
    try {
      const data = JSON.parse(responseText);
      if (data.tradeid) {
        window.postMessage({
          type: 'OPNSKIN_TRADE_DATA',
          tradeid: String(data.tradeid),
          tradeofferid: String(data.tradeofferid || offerId),
        }, '*');
        console.log(`[OPNSKIN-PAGE] tradeid=${data.tradeid}`);
      }
    } catch {}
  }

  // Log every request to steamcommunity so we can identify the accept endpoint (check console when you click Accept)
  function logRequest(method: string, url: string, status?: number) {
    if (typeof url !== 'string' || !url.includes('steamcommunity')) return;
    const msg = status != null ? `[OPNSKIN] ${method} ${url} → ${status}` : `[OPNSKIN] ${method} ${url}`;
    console.log(msg);
    window.postMessage({ type: 'OPNSKIN_REQUEST_LOG', method, url, status }, '*');
  }

  // Consider any POST to trade/tradeoffer that returns 200 and response looks like success
  function isTradeRelatedUrl(url: string): boolean {
    if (!url || typeof url !== 'string') return false;
    const u = url.toLowerCase();
    return u.includes('steamcommunity.com') && (u.includes('tradeoffer') || u.includes('/trade/'));
  }

  function looksLikeAcceptSuccess(responseText: string): boolean {
    const t = (responseText || '').toLowerCase();
    return (
      t.includes('"success":true') ||
      t.includes('"success": true') ||
      t.includes('tradeofferid') ||
      t.includes('tradeid') ||
      t.includes('receipt') ||
      t.includes('accepted') ||
      (t.includes('success') && t.length < 500)
    );
  }

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method: string, url: string, ...rest: any[]) {
    (this as any)._opnskin_url = url;
    (this as any)._opnskin_method = (method || 'GET').toUpperCase();
    if ((this as any)._opnskin_method === 'POST' && isTradeRelatedUrl(url)) {
      logRequest((this as any)._opnskin_method, url);
    }
    return origOpen.apply(this, [method, url, ...rest] as any);
  };
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (body?: any) {
    const xhr = this;
    xhr.addEventListener('load', function () {
      const url = (xhr as any)._opnskin_url;
      const method = (xhr as any)._opnskin_method || 'GET';
      if (method === 'POST' && isTradeRelatedUrl(url)) {
        logRequest(method, url, xhr.status);
      }
      if (
        method === 'POST' &&
        isTradeRelatedUrl(url) &&
        xhr.status >= 200 &&
        xhr.status < 300 &&
        looksLikeAcceptSuccess(xhr.responseText)
      ) {
        tryForwardTradeData(xhr.responseText);
        notifyAcceptIfNeeded();
      }
    });
    return origSend.apply(this, arguments as any);
  };

  const origFetch = window.fetch;
  window.fetch = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = typeof input === 'string' ? input : (input as Request).url;
    const method = (init?.method || (input as Request).method || 'GET').toUpperCase();
    if (method === 'POST' && isTradeRelatedUrl(url)) {
      logRequest(method, url);
    }
    return origFetch.apply(this, arguments as any).then((response) => {
      if (method === 'POST' && isTradeRelatedUrl(url)) {
        logRequest(method, url, response.status);
      }
      if (
        method === 'POST' &&
        isTradeRelatedUrl(url) &&
        response.status >= 200 &&
        response.status < 300
      ) {
        response.clone().text().then((text) => {
          if (looksLikeAcceptSuccess(text)) {
            tryForwardTradeData(text);
            notifyAcceptIfNeeded();
          }
        });
      }
      return response;
    });
  };

  // --- Detect user click on Accept Trade / confirmation modal (no storage needed, works before redirect) ---
  let acceptClickNotified = false;
  document.body.addEventListener(
    'click',
    (e) => {
      if (acceptClickNotified) return;
      const t = (e.target as HTMLElement);
      const el = t.closest?.('#trade_confirmbtn, #trade_offer_accept_btn, .newmodal_buttons .btn_green_white_innerfade, a.btn_green_white_innerfade[onclick*="ConfirmTradeOffer"]');
      if (!el) return;
      const text = (el.textContent || '').toLowerCase();
      if (text.includes('accept') || text.includes('confirm') || el.id === 'trade_offer_accept_btn' || el.id === 'trade_confirmbtn') {
        acceptClickNotified = true;
        window.postMessage({ type: 'OPNSKIN_ACCEPT_BUTTON_CLICKED' }, '*');
        console.log('[OPNSKIN-PAGE] Accept/Confirm button clicked');
      }
    },
    true
  );

  // --- Auto-accept: call Steam's native functions ---
  let attempts = 0;
  const interval = setInterval(() => {
    attempts++;
    if (attempts > 60) {
      clearInterval(interval);
      return;
    }

    // Try Steam's native accept function
    if (typeof w.ConfirmTradeOffer === 'function') {
      console.log('[OPNSKIN-PAGE] Calling ConfirmTradeOffer()');
      clearInterval(interval);
      w.ConfirmTradeOffer();
      window.postMessage({ type: 'OPNSKIN_ACCEPT_CLICKED' }, '*');
      return;
    }

    // Alternative: ActOnTradeOffer(offerID, 'accept')
    if (typeof w.ActOnTradeOffer === 'function') {
      console.log('[OPNSKIN-PAGE] Calling ActOnTradeOffer(accept)');
      clearInterval(interval);
      w.ActOnTradeOffer(offerId, 'accept');
      window.postMessage({ type: 'OPNSKIN_ACCEPT_CLICKED' }, '*');
      return;
    }

    // Alternative: find and click the accept btn via DOM
    const acceptBtn = document.getElementById('trade_confirmbtn')
      || document.querySelector('.modify_trade_offer_opts a.btn_green_white_innerfade');
    if (acceptBtn) {
      console.log('[OPNSKIN-PAGE] Clicking accept button via DOM');
      clearInterval(interval);
      (acceptBtn as HTMLElement).click();
      window.postMessage({ type: 'OPNSKIN_ACCEPT_CLICKED' }, '*');
      return;
    }
  }, 500);
})();
