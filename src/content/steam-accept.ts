// Content script on individual trade offer page (/tradeoffer/XXXXX/).
// Accepts the offer when it delivers an OpnSkin purchase (checked in steam/accept-check.ts), if the offers list or an OpnSkin link asked for it.
// On receipt page (/trade/XXXXX/receipt): parses received items to capture newAssetId.
import { showBanner } from '../utils/banner';
export {};

const offerIdMatch = window.location.pathname.match(/\/tradeoffer\/(\d+)/);
const pageOfferId = offerIdMatch ? offerIdMatch[1] : null;
const isReceiptPage = /\/trade\/\d+\/receipt/.test(window.location.pathname);
const receiptTradeIdMatch = window.location.pathname.match(/\/trade\/(\d+)\/receipt/);
const receiptTradeId = receiptTradeIdMatch ? receiptTradeIdMatch[1] : null;

function isOpnskinLink(): boolean {
  return new URLSearchParams(window.location.search).has('opnskin_tx');
}

// ── Receipt page: parse items and send newAssetId to OPNSKIN ──

if (isReceiptPage) {
  console.log('[OPNSKIN] Receipt page detected, parsing items and confirming');

  const receiptItems = parseReceiptItems();
  console.log(`[OPNSKIN] Parsed ${receiptItems.length} items from receipt page`);

  chrome.runtime.sendMessage(
    {
      type: 'ON_RECEIPT_PAGE',
      payload: {
        tradeid: receiptTradeId,
        receiptItems,
      },
    },
    (response) => {
      if (response?.success) {
        console.log('[OPNSKIN] confirm-receipt sent by background');
      } else if (response?.error) {
        console.warn('[OPNSKIN]', response.error);
      }
    }
  );
} else if (pageOfferId) {
  // Pre-fetch the JWT so it's ready if we decide to monitor API
  chrome.runtime.sendMessage({ type: 'FETCH_ACCESS_TOKEN' });
  console.log(`[OPNSKIN] Trade offer page #${pageOfferId}`);

  // Listen for tradeid extracted by the page-context script (MAIN world)
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.data?.type !== 'OPNSKIN_TRADE_DATA') return;
    const { tradeid, tradeofferid } = event.data;
    console.log(`[OPNSKIN] Captured tradeid=${tradeid} from accept response`);
    // Store tradeid alongside the pending accept so it's available if receipt page loads later
    chrome.runtime.sendMessage({
      type: 'STORE_TRADE_DATA',
      payload: { tradeid, tradeofferid },
    });
  });

  checkAndAccept();
}

// ── Receipt page parser ──
// Steam's receipt page embeds item data in <script> blocks.
// Formats seen: oItem = {...}; or oItem = JSON.parse('{...}');
// Items received from the other party use UserThem.AddItem(oItem)
// but we capture ALL oItem assignments — the server matches by classid+instanceid.

interface ReceiptItem {
  assetid: string;
  classid: string;
  instanceid: string;
  name: string;
}

function pushItem(items: ReceiptItem[], obj: any) {
  if (obj && obj.id && obj.classid) {
    items.push({
      assetid: String(obj.id),
      classid: String(obj.classid),
      instanceid: String(obj.instanceid || '0'),
      name: obj.market_hash_name || obj.name || '',
    });
  }
}

function parseReceiptItems(): ReceiptItem[] {
  const items: ReceiptItem[] = [];
  const scripts = document.querySelectorAll('script:not([src])');
  console.log(`[OPNSKIN] Scanning ${scripts.length} inline scripts for oItem`);

  for (const script of scripts) {
    const text = script.textContent || '';
    if (!text.includes('oItem')) continue;

    // Pattern 1: oItem = { ... }; (literal object)
    const literalRe = /oItem\s*=\s*\{/g;
    let m;
    while ((m = literalRe.exec(text)) !== null) {
      const startIdx = m.index + m[0].length - 1;
      const jsonStr = extractJsonFromText(text, startIdx);
      if (!jsonStr) continue;
      try {
        pushItem(items, JSON.parse(jsonStr));
      } catch {}
    }

    // Pattern 2: oItem = JSON.parse( '...' ) or oItem = JSON.parse("...")
    const jsonParseRe = /oItem\s*=\s*JSON\.parse\(\s*(['"])(.*?)\1\s*\)/g;
    while ((m = jsonParseRe.exec(text)) !== null) {
      try {
        const raw = m[2].replace(/\\'/g, "'").replace(/\\"/g, '"');
        pushItem(items, JSON.parse(raw));
      } catch {}
    }
  }

  // Fallback: scan page for data-economy-item attributes (some receipt pages embed data as HTML attrs)
  if (items.length === 0) {
    console.log('[OPNSKIN] No oItem found in scripts, trying data-economy-item fallback');
    for (const el of document.querySelectorAll('[data-economy-item]')) {
      try {
        const raw = el.getAttribute('data-economy-item');
        if (raw) pushItem(items, JSON.parse(raw));
      } catch {}
    }
  }

  console.log(`[OPNSKIN] parseReceiptItems found ${items.length} items: ${items.map(i => `${i.classid}/${i.instanceid}/${i.assetid}`).join(', ')}`);
  return items;
}

function extractJsonFromText(text: string, startIdx: number): string | null {
  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = startIdx; i < text.length; i++) {
    const c = text[i];
    if (escape) { escape = false; continue; }
    if (c === '\\' && inString) { escape = true; continue; }
    if (c === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (c === '{') depth++;
    if (c === '}') {
      depth--;
      if (depth === 0) return text.substring(startIdx, i + 1);
    }
  }
  return null;
}

// ── Trade offer page: auto-accept logic ──

async function checkAndAccept() {
  // The link only asks. The background decides, from OpnSkin and from Steam,
  // whether this offer delivers a purchase: anyone can write such a link.
  const resp: { pending?: { transactionId: string; itemName?: string } | null } | null = await chrome.runtime
    .sendMessage({ type: 'GET_PENDING_ACCEPT', payload: { tradeOfferId: pageOfferId, fromLink: isOpnskinLink() } })
    .catch(() => null);
  const pending = resp?.pending;

  if (!pending) {
    console.log('[OPNSKIN] No pending accept action');
    return;
  }

  const label = pending.itemName ? `"${pending.itemName}"` : 'this offer';
  console.log(`[OPNSKIN] Auto-accepting offer #${pageOfferId} for tx ${pending.transactionId}`);
  showBanner(chrome.i18n.getMessage('acceptingTrade', [label]) || `Accepting ${label}...`, 'info');

  injectAcceptScript();
  await waitForAcceptButton();
}

function injectAcceptScript() {
  const script = document.createElement('script');
  script.src = chrome.runtime.getURL('content/steam-accept-page.js');
  document.documentElement.appendChild(script);
}

async function waitForAcceptButton() {
  let attempts = 0;
  const maxAttempts = 60;

  const check = async () => {
    attempts++;

    const acceptBtn =
      document.querySelector('#you_notready') as HTMLElement ||
      document.querySelector('.readycheck:not(.ready)') as HTMLElement;

    if (acceptBtn) {
      acceptBtn.click();
      console.log('[OPNSKIN] Clicked ready checkbox');
      await sleep(300);
    }

    const acceptTradeBtn =
      document.querySelector('#trade_confirmbtn') as HTMLElement ||
      document.querySelector('.btn_green_white_innerfade[onclick*="ConfirmTradeOffer"]') as HTMLElement ||
      document.querySelector('a.btn_green_white_innerfade') as HTMLElement ||
      Array.from(document.querySelectorAll('a.btn_green_white_innerfade')).find((el) =>
        (el.textContent || '').toLowerCase().includes('accept')
      ) as HTMLElement | undefined;

    if (acceptTradeBtn) {
      console.log('[OPNSKIN] Found Accept Trade button');
      acceptTradeBtn.click();
      await sleep(1000);

      const confirmBtn = document.querySelector(
        '.newmodal_buttons .btn_green_white_innerfade, #trade_offer_accept_btn'
      ) as HTMLElement;

      if (confirmBtn) {
        confirmBtn.click();
        console.log('[OPNSKIN] Clicked confirmation');
      }
      return;
    }

    if (attempts < maxAttempts) {
      setTimeout(check, 500);
    } else {
      showBanner(chrome.i18n.getMessage('acceptButtonNotFound') || 'Accept button not found. Accept manually.', 'error');
    }
  };

  check();
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
