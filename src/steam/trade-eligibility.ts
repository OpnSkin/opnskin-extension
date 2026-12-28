/**
 * Can this Steam account trade right now? Rule on OpnSkin: no Steam Guard,
 * no trade.
 *
 * Only the user's own Steam session shows it. We load Steam's trade page
 * (tradeoffer/new for a partner, nothing is ever sent) and read:
 *  - g_daysMyEscrow / g_daysTheirEscrow: days Steam would hold a trade on
 *    each side (> 0 = no Steam Guard Mobile, or a recent security change)
 *  - otherwise Steam's error message (trade ban, new device, password reset,
 *    Steam Guard change…), classified by keywords; the raw text always goes
 *    with it so an unrecognised message can be added later.
 *
 * Two readings, reported to /api/extension/trade-eligibility:
 *  - account: against the OpnSkin witness account, every 6 hours
 *  - transaction: seller → buyer of each sale not yet sent, every 30 minutes,
 *    which also tells us whether the buyer can receive
 *
 * The page is requested in English so the keywords match for everyone.
 */

import { errorMessage } from '../utils/errors';
import { apiGet, apiPost } from '../api/opnskin-client';
import { captureError } from '../utils/sentry';
import { ACCOUNT_READING_KEY } from '../core/trade-status';

export type EligibilityReason = 'TRADE_BAN' | 'NEW_DEVICE' | 'PASSWORD_RESET' | 'STEAM_GUARD' | 'TRADE_HOLD' | 'UNKNOWN';

export interface EligibilityReading {
  sessionSteamId: string;
  canTrade: boolean;
  myEscrowDays: number | null;
  theirEscrowDays: number | null;
  blocker: 'self' | 'partner' | null;
  reason: EligibilityReason | null;
  message: string | null;
}

const LAST_RUN_KEY = 'opnskin_trade_eligibility_runs';
/** The last reversed trade seen, and when: an account reading older than it is due again. */
const REVERSAL_KEY = 'opnskin_last_reversal';
const ACCOUNT_EVERY_MS = 6 * 60 * 60 * 1000;
const TRANSACTION_EVERY_MS = 30 * 60 * 1000;
const PAGE_TIMEOUT_MS = 15_000;

const TRADE_URL_RE = /^https:\/\/steamcommunity\.com\/tradeoffer\/new\/\?partner=\d{1,10}&token=[A-Za-z0-9_-]{4,16}&l=english$/;

function stripTags(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Whose restriction the message is about, and why. Exported for tests. */
export function classifyMessage(message: string): { blocker: 'self' | 'partner' | null; reason: EligibilityReason } {
  const m = message.toLowerCase();
  // "You cannot trade with X because they …" names both: the partner wins.
  const blocker = /\b(they|their|this user|the other (user|party))\b/.test(m)
    ? 'partner'
    : /\b(you|your)\b/.test(m)
      ? 'self'
      : null;
  const reason: EligibilityReason = /new device|this device|new computer|new browser/.test(m)
    ? 'NEW_DEVICE'
    : /trade ban|trade-ban|banned|cooldown|restricted from trading|revers(ed|al|ing)/.test(m)
      ? 'TRADE_BAN'
      : /password/.test(m)
        ? 'PASSWORD_RESET'
        : /steam guard|authenticator|two-factor/.test(m)
          ? 'STEAM_GUARD'
          : /\bhold\b|escrow/.test(m)
            ? 'TRADE_HOLD'
            : 'UNKNOWN';
  return { blocker, reason };
}

/** Parse Steam's trade page. Null when it isn't a page we understand (logged out, captcha, …). Exported for tests. */
export function parseTradePage(html: string): EligibilityReading | null {
  const session = /g_steamID\s*=\s*"(\d{17})"/.exec(html)?.[1];
  if (!session) return null;

  const num = (re: RegExp) => {
    const v = re.exec(html)?.[1];
    return v === undefined ? null : Number(v);
  };
  const myEscrowDays = num(/g_daysMyEscrow\s*=\s*(\d+)/);
  const theirEscrowDays = num(/g_daysTheirEscrow\s*=\s*(\d+)/);
  if (myEscrowDays !== null || theirEscrowDays !== null) {
    return { sessionSteamId: session, canTrade: true, myEscrowDays, theirEscrowDays, blocker: null, reason: null, message: null };
  }

  const raw = /<div[^>]*id="error_msg"[^>]*>([\s\S]*?)<\/div>/i.exec(html)?.[1];
  if (!raw) return null;
  const message = stripTags(raw).slice(0, 500);
  if (!message) return null;
  const { blocker, reason } = classifyMessage(message);
  return { sessionSteamId: session, canTrade: false, myEscrowDays: null, theirEscrowDays: null, blocker, reason, message };
}

export async function readTradeEligibility(tradeUrl: string): Promise<EligibilityReading | null> {
  if (!TRADE_URL_RE.test(tradeUrl)) return null;
  const resp = await fetch(tradeUrl, {
    credentials: 'include',
    headers: { Accept: 'text/html' },
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
  });
  if (!resp.ok) return null;
  return parseTradePage(await resp.text());
}

interface Plan {
  probe: { url: string } | null;
  transactions: Array<{ transactionId: string; url: string }>;
}

type Runs = Record<string, number>;
type SeenReversal = { steamTradeId: string; at: number };

async function report(kind: 'account' | 'transaction', reading: EligibilityReading, transactionId?: string) {
  return apiPost<{ outcome: string }>('/api/extension/trade-eligibility', {
    kind,
    ...(transactionId ? { transactionId } : {}),
    ...reading,
  });
}

/**
 * A trade was just seen reversed: Steam blocks the account behind it for a
 * while, so its state is read now instead of at the next 6-hour turn. Once
 * per trade: the same reversal is seen again at every tick.
 */
export async function checkAccountAfterReversal(steamTradeId: string): Promise<void> {
  const last = (await chrome.storage.local.get(REVERSAL_KEY))[REVERSAL_KEY] as SeenReversal | undefined;
  if (last?.steamTradeId === steamTradeId) return;
  await chrome.storage.local.set({ [REVERSAL_KEY]: { steamTradeId, at: Date.now() } satisfies SeenReversal });
  await checkTradeEligibility();
}

/**
 * Called on the 3-minute alarm; does nothing until a reading is due. Each
 * page load is one request to Steam in the user's own session.
 */
export async function checkTradeEligibility(): Promise<void> {
  let plan: Plan;
  try {
    plan = await apiGet<Plan>('/api/extension/trade-eligibility');
  } catch {
    return; // logged out of OpnSkin, or offline
  }

  const stored = await chrome.storage.local.get([LAST_RUN_KEY, REVERSAL_KEY]);
  const runs = (stored[LAST_RUN_KEY] as Runs | undefined) ?? {};
  const reversedAt = (stored[REVERSAL_KEY] as SeenReversal | undefined)?.at ?? 0;
  const now = Date.now();
  const due: Array<{ key: string; kind: 'account' | 'transaction'; url: string; transactionId?: string }> = [];
  const lastAccount = runs.account ?? 0;
  if (plan.probe && (now - lastAccount > ACCOUNT_EVERY_MS || reversedAt > lastAccount)) {
    due.push({ key: 'account', kind: 'account', url: plan.probe.url });
  }
  for (const t of plan.transactions) {
    if (now - (runs[t.transactionId] ?? 0) > TRANSACTION_EVERY_MS) {
      due.push({ key: t.transactionId, kind: 'transaction', url: t.url, transactionId: t.transactionId });
    }
  }
  if (due.length === 0) return;

  for (const item of due) {
    try {
      const reading = await readTradeEligibility(item.url);
      // Unreadable page: try again at the next tick, don't stamp the run.
      if (!reading) continue;
      runs[item.key] = Date.now();
      if (item.kind === 'account') {
        await chrome.storage.local.set({ [ACCOUNT_READING_KEY]: { ...reading, at: Date.now() } });
      }
      const res = await report(item.kind, reading, item.transactionId);
      console.log(`[OPNSKIN] Trade eligibility (${item.kind}): canTrade=${reading.canTrade} myEscrow=${reading.myEscrowDays} theirEscrow=${reading.theirEscrowDays} → ${res.outcome}`);
    } catch (err) {
      console.warn(`[OPNSKIN] Trade eligibility ${item.kind} failed:`, errorMessage(err));
      captureError(err, { context: 'checkTradeEligibility', kind: item.kind });
    }
  }

  // Forget sales that are no longer in the plan.
  const keep = new Set(['account', ...plan.transactions.map((t) => t.transactionId)]);
  for (const k of Object.keys(runs)) if (!keep.has(k)) delete runs[k];
  await chrome.storage.local.set({ [LAST_RUN_KEY]: runs });
}
