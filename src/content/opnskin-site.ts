// Injected into opnskin.com (and localhost).
// Listens to messages from the React frontend and routes them to the background script.

window.addEventListener('message', (event) => {
  if (event.source !== window) return;

  if (
    event.data?.type === 'OPNSKIN_FORCE_INVENTORY' ||
    event.data?.type === 'OPNSKIN_SELL_SYNC_INVENTORY'
  ) {
    chrome.runtime
      .sendMessage({
        type: 'SELL_SYNC_INVENTORY',
        force: !!event.data?.force,
        appid: event.data?.appid,
      })
      .catch(() => {});
  }

  // Automatic Steam reconnection: the site asks whether it is on, and opens
  // the extension's window to turn it on (only an extension page may ask).
  if (event.data?.type === 'OPNSKIN_EXT_STATUS') {
    chrome.runtime
      .sendMessage({ type: 'SITE_EXT_STATUS' })
      .then((r) => window.postMessage({ type: 'OPNSKIN_EXT_STATUS_RESULT', autoLogin: !!r?.autoLogin, steamOk: !!r?.steamOk, version: r?.version ?? null }, '*'))
      .catch(() => {});
  }
  if (event.data?.type === 'OPNSKIN_EXT_ENABLE_AUTOLOGIN') {
    chrome.runtime.sendMessage({ type: 'SITE_OPEN_AUTOLOGIN' }).catch(() => {});
  }
  if (event.data?.type === 'OPNSKIN_PING_EXTENSION') {
    window.postMessage({ type: 'OPNSKIN_EXTENSION_READY' }, '*');
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'SELL_INVENTORY_SYNCED') {
    window.postMessage({ type: 'OPNSKIN_SELL_SYNC_DONE', success: true }, '*');
  }
  if (message?.type === 'SELL_INVENTORY_SYNC_FAILED') {
    window.postMessage(
      {
        type: 'OPNSKIN_SELL_SYNC_DONE',
        success: false,
        error: message.error || 'Inventory sync failed',
      },
      '*'
    );
  }
});

window.postMessage({ type: 'OPNSKIN_EXTENSION_READY' }, '*');
