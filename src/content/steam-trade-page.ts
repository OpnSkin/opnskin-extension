// Runs in MAIN world (page context) via <script src>.
// Access to Steam JS globals. Three jobs:
// 1. Force-load the right Steam inventory (CS2 / Dota2 / Rust / TF2)
//    — Steam's dropdown defaults to "Select an inventory" and the page never
//    preloads until the user clicks. Skipping this step was the #1 cause of
//    false "item not found" errors in prod.
// 2. Find and select the correct item in that inventory
// 3. Intercept /tradeoffer/new/send XHR+fetch to get tradeofferid + block
//    bait-and-switch trades that don't include the pinned assetIds.
//
// v1.17.0 — Multi-game support. (appId, contextId) read from URL params with
// 730/2 (CS2) fallback for legacy links built before the params existed.

(function () {
  const params = new URLSearchParams(window.location.search);
  const itemName = params.get('opnskin_item') ?? '';

  // (appId, contextId) tell Steam which inventory to load. Fallback 730/2
  // keeps legacy URLs working (old emails, shared links, pre-v1.17 listings).
  const appIdRaw = params.get('opnskin_appid');
  const contextIdRaw = params.get('opnskin_contextid');
  const APP_ID = Number(appIdRaw) > 0 ? Number(appIdRaw) : 730;
  const CONTEXT_ID = Number(contextIdRaw) > 0 ? Number(contextIdRaw) : 2;

  // Strict pin(s): Steam asset ids of the EXACT physical items the buyer
  // paid for. When present these are authoritative — class+instance and
  // name matching are NEVER used as a fallback. This protects float-sensitive
  // skins from bait-and-switch where the seller has multiple items sharing
  // the same classid+instanceid.
  //
  // Two input shapes are supported:
  //   - opnskin_assetids=a,b,c   → bulk group buy (N items, one Steam trade)
  //   - opnskin_assetid=a        → legacy single-item form, still honored
  // Both resolve to the same internal array `targetAssetIds`.
  const assetIdsParam = params.get('opnskin_assetids') ?? '';
  const singleAssetId = params.get('opnskin_assetid') ?? '';
  const targetAssetIds: string[] = assetIdsParam
    ? assetIdsParam.split(',').map((s) => s.trim()).filter(Boolean)
    : (singleAssetId ? [singleAssetId] : []);
  // Legacy fallback only — used when targetAssetIds is empty (listings created
  // before the assetId pin was introduced). Only meaningful for single-item.
  const targetClassId = params.get('opnskin_classid') ?? '';
  const targetInstanceId = params.get('opnskin_instanceid') ?? '';
  if (!itemName) return;

  window.close = function () {
    console.log('[OPNSKIN-PAGE] Blocked window.close(), tab stays open');
  };

  console.log('[OPNSKIN-PAGE] Looking for item:', itemName, `(app ${APP_ID}, ctx ${CONTEXT_ID})`);
  if (targetAssetIds.length > 0) console.log(`[OPNSKIN-PAGE] STRICT assetids (${targetAssetIds.length}):`, targetAssetIds);
  if (targetClassId) console.log('[OPNSKIN-PAGE] classid:', targetClassId, 'instanceid:', targetInstanceId);

  interceptTradeOfferSend();
  // Kick off the inventory load before polling. The poll itself handles the
  // "still loading" case so we don't need to await — letting both run in
  // parallel is fine and shaves a few hundred ms.
  ensureInventoryLoaded(APP_ID, CONTEXT_ID);
  findAndSelectItem();

  // ─── INVENTORY LOADER ───
  //
  // Steam's trade page renders the dropdown empty by default — `getInventory`
  // returns null and the DOM contains no items until the user selects a game.
  // We force the selection programmatically via three strategies, in order of
  // robustness. They are not mutually exclusive: we run all of them because
  // Steam ships different builds (legacy vs new tradeoffer UI) and the JS
  // globals differ across them. Whichever wins, the poll in findAndSelectItem
  // will pick up the loaded inventory.

  function ensureInventoryLoaded(appId: number, contextId: number) {
    const w = window as any;
    console.log(`[OPNSKIN-PAGE] Loading inventory ${appId}/${contextId}…`);
    window.postMessage({ type: 'OPNSKIN_INVENTORY_LOADING', appId, contextId }, '*');

    // Strategy A (primary, DOM-based): simulate a change on the right
    // <select>. The 2026 Steam trade page renders 2 visible inventory
    // dropdowns (Your / Their) as raw <select> elements with no id/name —
    // the options carry `value="<appId>"` (no contextId in the value).
    // We pick the FIRST <select> with a matching appId option, which is
    // "Your inventory" by DOM order in Steam's standard layout. Steam's
    // own change handler then loads + renders the inventory.
    //
    // This replaced the previous Strategy A (`UserYou.LoadInventory`) and
    // Strategy B (`#inventory_select_your_inventory`) which targeted a
    // tab anchor, not the dropdown.
    try {
      const selects = document.querySelectorAll('select');
      for (const select of Array.from(selects)) {
        const opt = Array.from(select.options).find(
          (o) => o.value === String(appId),
        );
        if (opt) {
          select.value = opt.value;
          select.dispatchEvent(new Event('change', { bubbles: true }));
          console.log(`[OPNSKIN-PAGE] Triggered inventory ${appId} via <select>`);
          return;
        }
      }
      console.warn('[OPNSKIN-PAGE] No <select> with appId option found, falling back to SelectInventory()');
    } catch (e) {
      console.warn('[OPNSKIN-PAGE] Select simulation failed', e);
    }

    // Strategy B (fallback): direct call to Steam's SelectInventory with
    // the user-bound context object. `g_rgAppContextData[appId].rgContexts[ctx]`
    // crashes inside SelectInventoryFromUser because it lacks the user link;
    // `UserYou.rgContexts[appId][ctx]` is the same shape but bound to the
    // current user — that's what Steam's own dropdown handler passes.
    try {
      const rgContext = w.UserYou?.rgContexts?.[appId]?.[contextId];
      if (rgContext && typeof w.SelectInventory === 'function') {
        w.SelectInventory(rgContext);
        console.log('[OPNSKIN-PAGE] Triggered inventory via SelectInventory(UserYou.rgContexts)');
      }
    } catch (e) {
      console.warn('[OPNSKIN-PAGE] SelectInventory fallback failed', e);
    }
  }

  // ─── ITEM SELECTION (multi-strategy) ───

  function findAndSelectItem() {
    // First attempt immediately — when the inventory was pre-warmed (hover
    // pre-fetch on opnskin.com → browser cache hit) the data is already in
    // window.UserYou by the time this script runs, and we'd waste 25ms idling.
    if (tryFind()) return;

    let attempts = 0;
    // 30s total (25ms × 1200). Poll interval tightened from 50ms to 25ms in
    // v1.17 — once the inventory data is ready, the only thing standing
    // between us and the autofill is how fast we notice. 25ms is a safe
    // middle: tighter than browser frame budget but not CPU-heavy.
    const MAX_ATTEMPTS = 1200;
    const interval = setInterval(() => {
      attempts++;
      if (tryFind() || attempts >= MAX_ATTEMPTS) {
        clearInterval(interval);
        if (attempts >= MAX_ATTEMPTS) {
          console.warn('[OPNSKIN-PAGE] Max attempts reached, item not found');
          window.postMessage({ type: 'OPNSKIN_ITEM_NOT_FOUND' }, '*');
        }
      }
    }, 25);
  }

  // Strategy 1: Steam's UserYou global
  function getInventoryFromUserYou(): Record<string, any> | null {
    try {
      const w = window as any;
      const inv = w.UserYou?.getInventory?.(APP_ID, CONTEXT_ID);
      if (inv?.rgInventory && Object.keys(inv.rgInventory).length > 0) {
        return inv.rgInventory;
      }
    } catch {}
    return null;
  }

  // Strategy 2: g_rgAppContextData global
  function getInventoryFromContextData(): Record<string, any> | null {
    try {
      const w = window as any;
      return w.g_rgAppContextData?.[APP_ID]?.rgContexts?.[CONTEXT_ID]?.inventory?.rgInventory ?? null;
    } catch {}
    return null;
  }

  // Strategy 3: scrape items directly from the DOM as last resort
  function getInventoryFromDOM(): Array<{ el: HTMLElement; classid: string; instanceid: string; name: string; assetId: string }> {
    const results: Array<{ el: HTMLElement; classid: string; instanceid: string; name: string; assetId: string }> = [];
    const items = document.querySelectorAll(
      '#inventory_select_your_inventory .inventory_ctn:not([style*="display: none"]) .itemHolder .item'
    );
    if (items.length === 0) {
      // Broader fallback: other extensions may restructure containers
      const fallback = document.querySelectorAll(`.itemHolder .item.app${APP_ID}`);
      fallback.forEach((el) => extractDomItem(el as HTMLElement, results));
      return results;
    }
    items.forEach((el) => extractDomItem(el as HTMLElement, results));
    return results;
  }

  function extractDomItem(
    el: HTMLElement,
    results: Array<{ el: HTMLElement; classid: string; instanceid: string; name: string; assetId: string }>
  ) {
    const id = el.id || '';
    // Standard format: item<appId>_<contextId>_<assetId>
    const match = id.match(new RegExp(`item${APP_ID}_${CONTEXT_ID}_(\\d+)`));
    const assetId = match?.[1] ?? '';
    const rgItem = (el as any).rgItem;
    if (rgItem) {
      results.push({
        el,
        classid: String(rgItem.classid || ''),
        instanceid: String(rgItem.instanceid || '0'),
        name: rgItem.market_hash_name || rgItem.name || '',
        assetId: assetId || String(rgItem.id || rgItem.assetid || ''),
      });
    } else if (assetId) {
      results.push({ el, classid: '', instanceid: '0', name: '', assetId });
    }
  }

  function tryFind(): boolean {
    // Try global-based strategies first (most reliable)
    const inventory = getInventoryFromUserYou() || getInventoryFromContextData();
    if (inventory) {
      const keys = Object.keys(inventory);
      if (keys.length === 0) return false;
      console.log(`[OPNSKIN-PAGE] Inventory loaded: ${keys.length} items (globals)`);
      window.postMessage({ type: 'OPNSKIN_INVENTORY_LOADED', count: keys.length }, '*');

      // Priority 0 (STRICT): exact assetId match for every pinned id. When
      // the buyer paid for specific physical items we MUST autofill each of
      // them — no class+instance, no name fallback. Bulk group buys list
      // several assetIds; ALL of them must be present in the seller's
      // inventory or we refuse (atomic: better to surface a clear error
      // than ship an incomplete trade that would be refunded by scam
      // detection server-side anyway).
      if (targetAssetIds.length > 0) {
        const resolved: Array<{ asset: any; id: string }> = [];
        const missing: string[] = [];
        for (const wanted of targetAssetIds) {
          let hit: { asset: any; id: string } | null = null;
          for (const id of keys) {
            const a = inventory[id];
            if (
              String(id) === wanted ||
              String(a.id || '') === wanted ||
              String(a.assetid || '') === wanted
            ) {
              hit = { asset: a, id: String(id) };
              break;
            }
          }
          if (hit) resolved.push(hit);
          else missing.push(wanted);
        }

        if (missing.length > 0) {
          console.warn(
            '[OPNSKIN-PAGE] STRICT assetids missing from inventory, refusing to autofill partial',
            { missing, inventorySize: keys.length },
          );
          window.postMessage(
            {
              type: 'OPNSKIN_ITEM_NOT_FOUND',
              reason: 'assetid_not_in_inventory',
              missing,
              requested: targetAssetIds,
            },
            '*',
          );
          return true;
        }

        // Try to select every resolved asset. If any one of them couldn't be
        // selected this tick (selectItemFromGlobals returns false → DOM not
        // ready yet, no data-only fallback available), keep polling rather
        // than exiting with a partial selection. The outer 30s timeout still
        // bounds the worst case.
        let allSelected = true;
        for (const { asset, id } of resolved) {
          if (!selectItemFromGlobals(asset, id)) allSelected = false;
        }
        return allSelected;
      }

      // Legacy fallback path — only reached when no targetAssetId was
      // provided (older listings predating the pin). Keep class+instance and
      // name matching for backwards compatibility.
      if (targetClassId) {
        for (const id of keys) {
          const a = inventory[id];
          if (
            String(a.classid) === targetClassId &&
            String(a.instanceid || '0') === (targetInstanceId || '0')
          ) {
            return selectItemFromGlobals(a, id);
          }
        }
      }

      for (const id of keys) {
        const a = inventory[id];
        const name = a.market_hash_name || a.name || '';
        if (name === itemName) return selectItemFromGlobals(a, id);
      }

      const base = itemName.split(' (')[0];
      for (const id of keys) {
        const a = inventory[id];
        const name = a.market_hash_name || a.name || '';
        if (name.startsWith(base)) return selectItemFromGlobals(a, id);
      }

      window.postMessage({ type: 'OPNSKIN_ITEM_NOT_FOUND' }, '*');
      return true;
    }

    // Strategy 3: DOM-based fallback when globals are unavailable/modified
    const domItems = getInventoryFromDOM();
    if (domItems.length === 0) return false;
    console.log(`[OPNSKIN-PAGE] Inventory loaded: ${domItems.length} items (DOM fallback)`);
    window.postMessage({ type: 'OPNSKIN_INVENTORY_LOADED', count: domItems.length }, '*');

    // STRICT assetids path on DOM-only fallback as well. Require every
    // pinned assetId to be present before we select anything; if any is
    // missing we keep polling (DOM may still be lazy-loading items). The
    // outer interval timeout will eventually emit OPNSKIN_ITEM_NOT_FOUND.
    if (targetAssetIds.length > 0) {
      const byAssetId = new Map(domItems.map((it) => [it.assetId, it] as const));
      if (targetAssetIds.every((id) => byAssetId.has(id))) {
        for (const id of targetAssetIds) {
          const it = byAssetId.get(id)!;
          selectItemFromDOM(it.el);
        }
        return true;
      }
      return false;
    }

    if (targetClassId) {
      for (const item of domItems) {
        if (item.classid === targetClassId && (item.instanceid || '0') === (targetInstanceId || '0')) {
          return selectItemFromDOM(item.el);
        }
      }
    }

    for (const item of domItems) {
      if (item.name === itemName) return selectItemFromDOM(item.el);
    }

    const base = itemName.split(' (')[0];
    for (const item of domItems) {
      if (item.name.startsWith(base)) return selectItemFromDOM(item.el);
    }

    // DOM items exist but none matched — don't report not-found yet,
    // some items may still be loading (lazy render). Return false to keep trying.
    return false;
  }

  // ─── SELECT ITEM (from globals path) ───

  function selectItemFromGlobals(asset: any, assetId: string): boolean {
    const w = window as any;

    // Method 1 (DATA-FIRST, v1.17): SelectItemFromInventory takes raw IDs and
    // bypasses the DOM. When Steam has finished its XHR but not yet rendered
    // the item tiles (the "data ready, DOM not yet" window — up to ~1s on
    // large inventories) this is the only path that succeeds immediately.
    // Tried first so we don't sit waiting for render when we don't need to.
    if (typeof w.SelectItemFromInventory === 'function') {
      try {
        w.SelectItemFromInventory(APP_ID, CONTEXT_ID, assetId);
        console.log(`[OPNSKIN-PAGE] Item selected via SelectItemFromInventory: ${assetId}`);
        window.postMessage({ type: 'OPNSKIN_ITEM_SELECTED' }, '*');
        return true;
      } catch (e) {
        console.warn('[OPNSKIN-PAGE] SelectItemFromInventory threw, trying DOM paths', e);
      }
    }

    // Method 2: use Steam's MoveItemToTrade directly with the element
    if (typeof w.MoveItemToTrade === 'function') {
      const el = findElement(asset, assetId);
      if (el) {
        try {
          w.MoveItemToTrade(el);
          console.log(`[OPNSKIN-PAGE] Item selected via MoveItemToTrade: ${assetId}`);
          window.postMessage({ type: 'OPNSKIN_ITEM_SELECTED' }, '*');
          return true;
        } catch (e) {
          console.warn('[OPNSKIN-PAGE] MoveItemToTrade failed, trying fallbacks', e);
        }
      }
    }

    // Method 3: simulate click on the item element (handles overlay wrappers)
    const el = findElement(asset, assetId);
    if (el) {
      clickThroughOverlays(el);
      console.log(`[OPNSKIN-PAGE] Item selected via click: ${assetId}`);
      window.postMessage({ type: 'OPNSKIN_ITEM_SELECTED' }, '*');
      return true;
    }

    // No method available right now (DOM not rendered AND no
    // SelectItemFromInventory). Keep polling — the outer loop will retry and
    // the 30s overall timeout still applies. Returning false here was a real
    // bug in v1.16: a transient "DOM not ready" race would emit a false
    // OPNSKIN_ITEM_NOT_FOUND and stop the poll prematurely.
    return false;
  }

  function findElement(asset: any, assetId: string): HTMLElement | null {
    // Try asset.element first (Steam attaches it)
    if (asset.element instanceof HTMLElement) return asset.element;

    // Standard Steam ID format
    const el1 = document.getElementById(`item${APP_ID}_${CONTEXT_ID}_${assetId}`);
    if (el1) return el1;

    // Fallback ID format
    const el2 = document.getElementById(`item${assetId}`);
    if (el2) return el2;

    // Query by data attribute (some extensions add these)
    const el3 = document.querySelector(`[data-assetid="${assetId}"]`) as HTMLElement | null;
    if (el3) return el3;

    // Query by rgItem reference on DOM elements
    const allItems = document.querySelectorAll(`.item.app${APP_ID}`);
    for (const item of allItems) {
      const rgItem = (item as any).rgItem;
      if (rgItem && (String(rgItem.id) === assetId || String(rgItem.assetid) === assetId)) {
        return item as HTMLElement;
      }
    }

    return null;
  }

  // ─── SELECT ITEM (from DOM path) ───

  function selectItemFromDOM(el: HTMLElement): boolean {
    const w = window as any;

    if (typeof w.MoveItemToTrade === 'function') {
      try {
        w.MoveItemToTrade(el);
        console.log('[OPNSKIN-PAGE] Item selected via MoveItemToTrade (DOM path)');
        window.postMessage({ type: 'OPNSKIN_ITEM_SELECTED' }, '*');
        return true;
      } catch {}
    }

    clickThroughOverlays(el);
    console.log('[OPNSKIN-PAGE] Item selected via click (DOM path)');
    window.postMessage({ type: 'OPNSKIN_ITEM_SELECTED' }, '*');
    return true;
  }

  // Click through potential overlays added by other extensions
  function clickThroughOverlays(el: HTMLElement) {
    // Dispatch a real MouseEvent so it propagates correctly even through overlays
    const rect = el.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;

    // First, try direct click
    el.click();

    // If the element isn't selected after a tick, dispatch a composed event at center
    setTimeout(() => {
      const topEl = document.elementFromPoint(centerX, centerY);
      if (topEl && topEl !== el && el.contains(topEl) === false) {
        // There's an overlay — click the actual underlying element
        el.dispatchEvent(new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: centerX,
          clientY: centerY,
        }));
      }
    }, 50);
  }

  // ─── XHR + FETCH INTERCEPTION ───

  function interceptTradeOfferSend() {
    interceptXHR();
    interceptFetch();
    console.log('[OPNSKIN-PAGE] XHR + fetch interceptors ready');
  }

  // Parse the form-encoded body of /tradeoffer/new/send and pull the
  // assetids the seller is about to give to the buyer. Steam serialises
  // them inside `json_tradeoffer` as { me: { assets: [{ assetid }] } }.
  function extractGivenAssetIds(body: any): string[] {
    if (!body) return [];
    try {
      let jsonStr = '';
      if (typeof body === 'string') {
        const parsed = new URLSearchParams(body);
        jsonStr = parsed.get('json_tradeoffer') || '';
      } else if (body instanceof FormData) {
        jsonStr = String(body.get('json_tradeoffer') || '');
      } else if (body instanceof URLSearchParams) {
        jsonStr = body.get('json_tradeoffer') || '';
      }
      if (!jsonStr) return [];
      const json = JSON.parse(jsonStr);
      const assets = json?.me?.assets;
      if (!Array.isArray(assets)) return [];
      return assets
        .map((a: any) => String(a?.assetid || ''))
        .filter((s: string) => s.length > 0);
    } catch (e) {
      console.warn('[OPNSKIN-PAGE] Failed to parse trade send body:', e);
      return [];
    }
  }

  // Validate that the trade the seller is sending actually contains the
  // pinned assetId. If not, this is a bait-and-switch attempt — block the
  // outbound request and surface an error. Returns true when the request
  // should be allowed to proceed.
  function validateOutgoingTrade(givenAssetIds: string[]): boolean {
    if (targetAssetIds.length === 0) return true; // legacy listing — nothing to enforce
    if (givenAssetIds.length === 0) {
      // We couldn't parse the body — fail open and let the server-side
      // trade-history check catch the mismatch. Logging only.
      console.warn('[OPNSKIN-PAGE] Could not extract assetids from trade send body');
      return true;
    }
    const missing = targetAssetIds.filter((id) => !givenAssetIds.includes(id));
    if (missing.length > 0) {
      console.error(
        '[OPNSKIN-PAGE] BAIT-AND-SWITCH BLOCKED: trade is missing pinned assetId(s)',
        { expected: targetAssetIds, missing, given: givenAssetIds },
      );
      window.postMessage(
        {
          type: 'OPNSKIN_TRADE_BLOCKED',
          reason: 'wrong_assetid_in_payload',
          expected: targetAssetIds,
          missing,
          given: givenAssetIds,
        },
        '*',
      );
      return false;
    }
    return true;
  }

  function handleTradeResponse(responseText: string) {
    try {
      const resp = JSON.parse(responseText);
      const offerId = resp.tradeofferid;
      const needsMobile = !!resp.needs_mobile_confirmation;
      const needsEmail = !!resp.needs_email_confirmation;

      console.log('[OPNSKIN-PAGE] Trade created:', { offerId, needsMobile, needsEmail });

      if (offerId) {
        window.postMessage({
          type: 'OPNSKIN_TRADE_CREATED',
          tradeOfferId: String(offerId),
          needsMobileConfirmation: needsMobile || needsEmail,
        }, '*');
      }
    } catch (e) {
      console.warn('[OPNSKIN-PAGE] Failed to parse trade response:', e);
    }
  }

  function interceptXHR() {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (
      this: XMLHttpRequest, method: string, url: string | URL, ...args: any[]
    ) {
      (this as any)._opnskinUrl = String(url);
      return origOpen.apply(this, [method, url, ...args] as any);
    };

    XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, ...args: any[]) {
      const url = (this as any)._opnskinUrl || '';
      if (url.includes('/tradeoffer/new/send')) {
        console.log('[OPNSKIN-PAGE] Intercepted XHR /tradeoffer/new/send');
        const body = args[0];
        const givenAssetIds = extractGivenAssetIds(body);
        if (!validateOutgoingTrade(givenAssetIds)) {
          // Abort the request locally so Steam never sees it. The seller
          // gets a clear error and the buyer is not at risk of accepting
          // the wrong item.
          try { this.abort(); } catch {}
          return;
        }
        this.addEventListener('load', function () {
          handleTradeResponse(this.responseText);
        });
      }
      return origSend.apply(this, args as any);
    };
  }

  function interceptFetch() {
    const origFetch = window.fetch;
    window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

      if (url.includes('/tradeoffer/new/send')) {
        console.log('[OPNSKIN-PAGE] Intercepted fetch /tradeoffer/new/send');
        const body = init?.body;
        const givenAssetIds = extractGivenAssetIds(body);
        if (!validateOutgoingTrade(givenAssetIds)) {
          // Reject the request locally — return a synthetic 400 so Steam's
          // own UI shows an error rather than letting a wrong-item trade fly.
          return Promise.resolve(
            new Response(
              JSON.stringify({ strError: 'OPNSKIN: wrong assetId, refusing to send trade' }),
              { status: 400, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        const promise = origFetch.apply(this, [input, init] as any);
        promise.then(async (response) => {
          try {
            const cloned = response.clone();
            const text = await cloned.text();
            handleTradeResponse(text);
          } catch {}
        });
        return promise;
      }

      return origFetch.apply(this, [input, init] as any);
    };
  }
})();
