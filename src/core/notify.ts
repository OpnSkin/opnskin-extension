/**
 * Browser notifications for trade events. Off by default: the user turns them
 * on in the panel settings, which asks for the optional `notifications`
 * permission at that moment (so updating never asks existing users for a new
 * permission).
 *
 * One notification per transaction and status, the first time the background
 * poll sees it. When notifications are switched on, everything already there
 * is marked as seen, so turning them on never floods the screen.
 *
 * What is notified, and where a click goes:
 *   - seller, PENDING      "Sold" → the site's trades page (the sale is accepted there or in the panel)
 *   - seller, ACCEPTED     "Send the trade" → the Steam trade page, pre-filled
 *   - buyer,  TRADE_SENT   "Your item is on its way" → the Steam offer to accept
 *   - seller, COMPLETED    "Paid out" → the site's trades page
 *
 * Cross-listing (markets/crosslist.ts), through notifyEvent:
 *   - sold on another site       "Sold on CSFloat!" → that site, where the sale is completed
 *   - a listing elsewhere could not be removed after a sale  "Remove it by hand" → that site
 */

import type { OpnskinTransaction } from '../utils/types';
import { sendTradeUrl, acceptTradeUrl, OPNSKIN_BASE_URL } from '../api/opnskin-client';
import type { Market } from '../markets/keys';
import { getSettings } from './settings';

const SEEN_KEY = 'opnskin_notified';
const SEEN_MAX = 500;
const PREFIX = 'opnskin-tx:';

function lang(): 'fr' | 'en' {
  try {
    return chrome.i18n.getUILanguage().toLowerCase().startsWith('fr') ? 'fr' : 'en';
  } catch {
    return 'en';
  }
}

const TEXT = {
  fr: {
    sold: 'Vendu !',
    soldBody: (n: string) => `${n} : accepte la vente pour lancer l’échange.`,
    send: 'Envoie l’échange',
    sendBody: (n: string) => `${n} : l’offre Steam est prête, il ne reste qu’à l’envoyer.`,
    incoming: 'Ton item arrive',
    incomingBody: (n: string) => `${n} : accepte l’offre sur Steam.`,
    paid: 'Vente versée',
    paidBody: (n: string, p: string) => `${n} : ${p} sur ton solde.`,
  },
  en: {
    sold: 'Sold!',
    soldBody: (n: string) => `${n}: accept the sale to start the trade.`,
    send: 'Send the trade',
    sendBody: (n: string) => `${n}: the Steam offer is ready, just send it.`,
    incoming: 'Your item is on its way',
    incomingBody: (n: string) => `${n}: accept the offer on Steam.`,
    paid: 'Sale paid out',
    paidBody: (n: string, p: string) => `${n}: ${p} added to your balance.`,
  },
};

type Kind = 'sold' | 'send' | 'incoming' | 'paid';

function kindOf(tx: OpnskinTransaction): Kind | null {
  if (tx.isSeller && tx.status === 'PENDING') return 'sold';
  if (tx.isSeller && tx.status === 'ACCEPTED') return 'send';
  if (tx.isBuyer && tx.status === 'TRADE_SENT') return 'incoming';
  if (tx.isSeller && tx.status === 'COMPLETED') return 'paid';
  return null;
}

/** Where a click goes, per notification id. In storage.session: the worker may sleep before the click. */
const TARGETS_KEY = 'opnskin_notif_targets';

async function setTarget(id: string, url: string): Promise<void> {
  const all = ((await chrome.storage.session.get(TARGETS_KEY))[TARGETS_KEY] as Record<string, string> | undefined) ?? {};
  all[id] = url;
  await chrome.storage.session.set({ [TARGETS_KEY]: all });
}

async function takeTarget(id: string): Promise<string | null> {
  const all = ((await chrome.storage.session.get(TARGETS_KEY))[TARGETS_KEY] as Record<string, string> | undefined) ?? {};
  const url = all[id] ?? null;
  delete all[id];
  await chrome.storage.session.set({ [TARGETS_KEY]: all });
  return url;
}

async function getSeen(): Promise<string[]> {
  return ((await chrome.storage.local.get(SEEN_KEY))[SEEN_KEY] as string[] | undefined) ?? [];
}

/** Called when the user switches notifications on: what exists now is old news. */
export async function markAllSeen(transactions: OpnskinTransaction[]): Promise<void> {
  const keys = transactions.filter((tx) => kindOf(tx)).map((tx) => `${tx.id}:${tx.status}`);
  const seen = await getSeen();
  await chrome.storage.local.set({ [SEEN_KEY]: [...new Set([...keys, ...seen])].slice(0, SEEN_MAX) });
}

export async function notifyTradeEvents(transactions: OpnskinTransaction[]): Promise<void> {
  const settings = await getSettings();
  if (!settings.notify || !chrome.notifications) return;
  const granted = await chrome.permissions.contains({ permissions: ['notifications'] }).catch(() => false);
  if (!granted) return;

  const seen = await getSeen();
  const seenSet = new Set(seen);
  const fresh: string[] = [];
  const t = TEXT[lang()];
  // A bundle sends one offer: one notification per group and status.
  const doneGroups = new Set<string>();

  for (const tx of transactions) {
    const kind = kindOf(tx);
    if (!kind) continue;
    const key = `${tx.id}:${tx.status}`;
    if (seenSet.has(key)) continue;
    fresh.push(key);
    const groupKey = tx.tradeGroupId ? `${tx.tradeGroupId}:${tx.status}` : null;
    if (groupKey && doneGroups.has(groupKey)) continue;
    if (groupKey) doneGroups.add(groupKey);

    const count = tx.tradeGroupId ? transactions.filter((x) => x.tradeGroupId === tx.tradeGroupId && x.status === tx.status).length : 1;
    const name = count > 1 ? `${count} items` : tx.offer?.item?.name ?? 'Item';
    const price = new Intl.NumberFormat(chrome.i18n.getUILanguage(), { style: 'currency', currency: 'EUR' }).format(tx.offer?.price ?? 0);
    const title = kind === 'sold' ? t.sold : kind === 'send' ? t.send : kind === 'incoming' ? t.incoming : t.paid;
    const message =
      kind === 'sold' ? t.soldBody(name) : kind === 'send' ? t.sendBody(name) : kind === 'incoming' ? t.incomingBody(name) : t.paidBody(name, price);
    const target =
      kind === 'send' ? sendTradeUrl(tx, transactions) ?? `${OPNSKIN_BASE_URL}/trades` : kind === 'incoming' ? acceptTradeUrl(tx) : `${OPNSKIN_BASE_URL}/trades`;

    const id = `${PREFIX}${tx.id}:${tx.status}`;
    await setTarget(id, target);
    try {
      chrome.notifications.create(id, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title,
        message,
        // No `priority`: Firefox rejects options it does not know.
      });
    } catch {
      /* a notification that cannot be shown is not worth failing the poll */
    }
  }

  if (fresh.length) await chrome.storage.local.set({ [SEEN_KEY]: [...fresh, ...seen].slice(0, SEEN_MAX) });
}

let listening = false;

/**
 * The click listener. chrome.notifications only exists once the optional
 * permission is granted, so the background calls this at start AND when the
 * permission is added while it runs.
 */
export function listenNotificationClicks(): void {
  if (listening || !chrome.notifications?.onClicked) return;
  listening = true;
  chrome.notifications.onClicked.addListener((id) => {
    if (!id.startsWith(PREFIX)) return;
    takeTarget(id)
      .catch(() => null)
      .then((url) => chrome.tabs.create({ url: url ?? `${OPNSKIN_BASE_URL}/trades` }))
      .catch(() => {});
    try {
      chrome.notifications.clear(id);
    } catch {
      /* already gone */
    }
  });
}

/**
 * One notification for an event that is not an OpnSkin transaction (a sale on
 * another marketplace), shown once per `key`, with the same switch and
 * permission as the rest.
 */
export async function notifyEvent(key: string, title: string, message: string, target: string): Promise<void> {
  const settings = await getSettings();
  if (!settings.notify || !chrome.notifications) return;
  const granted = await chrome.permissions.contains({ permissions: ['notifications'] }).catch(() => false);
  if (!granted) return;
  const seen = await getSeen();
  if (seen.includes(key)) return;
  await chrome.storage.local.set({ [SEEN_KEY]: [key, ...seen].slice(0, SEEN_MAX) });
  const id = `${PREFIX}${key}`;
  await setTarget(id, target);
  try {
    chrome.notifications.create(id, { type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title, message });
  } catch {
    /* not shown: nothing else to do */
  }
}

/** Texts for the cross-listing notifications, in the browser's language. */
export const CROSS_TEXT = {
  fr: {
    soldOn: (site: string) => `Vendu sur ${site} !`,
    body: {
      csfloat: (n: string, off: string) => `${n} : envoie l’échange sur CSFloat.${off ? ` Retiré de ${off}.` : ''}`,
      dmarket: (n: string, off: string) => `${n} : accepte la vente sur DMarket (12 h max), puis confirme l’échange.${off ? ` Retiré de ${off}.` : ''}`,
      skins: (n: string, off: string) => `${n} : envoie l’échange depuis le panneau OpnSkin.${off ? ` Retiré de ${off}.` : ''}`,
      whitemarket: (n: string, off: string) => `${n} : envoie l’échange depuis le panneau OpnSkin.${off ? ` Retiré de ${off}.` : ''}`,
    } satisfies Record<Market, (name: string, off: string) => string>,
    manual: (site: string) => `À retirer de ${site} à la main`,
    manualBody: (n: string, soldOn: string) => `${n} est vendu sur ${soldOn}, mais l’annonce n’a pas pu être retirée : retire-la vite pour éviter une double vente.`,
  },
  en: {
    soldOn: (site: string) => `Sold on ${site}!`,
    body: {
      csfloat: (n: string, off: string) => `${n}: send the trade on CSFloat.${off ? ` Removed from ${off}.` : ''}`,
      dmarket: (n: string, off: string) => `${n}: accept the sale on DMarket (12 h at most), then confirm the trade.${off ? ` Removed from ${off}.` : ''}`,
      skins: (n: string, off: string) => `${n}: send the trade from the OpnSkin panel.${off ? ` Removed from ${off}.` : ''}`,
      whitemarket: (n: string, off: string) => `${n}: send the trade from the OpnSkin panel.${off ? ` Removed from ${off}.` : ''}`,
    } satisfies Record<Market, (name: string, off: string) => string>,
    manual: (site: string) => `Remove it from ${site} by hand`,
    manualBody: (n: string, soldOn: string) => `${n} sold on ${soldOn}, but the listing could not be removed: take it down quickly to avoid selling it twice.`,
  },
};

export function notifyLang(): 'fr' | 'en' {
  return lang();
}
