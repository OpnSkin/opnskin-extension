/**
 * One page of Steam's inventory history (steamcommunity.com/profiles/<id>/inventoryhistory),
 * read with the browser's own Steam session: every item of one game that entered (+)
 * or left (−) the inventory, with its minute. It is what makes the wallet
 * curve exact: a trade, a purchase, a sale, a case opened lands at its time,
 * instead of between two readings of the inventory. Paced and uploaded by
 * history-import.ts.
 *
 * Only names, counts and times leave the browser: no trade partner, no asset
 * id, no message.
 */
import { parseHistoryHtml, type HistoryCursor, type ParsedPage } from './inventory-history-parse';

async function cookie(name: string): Promise<string | null> {
  try {
    return (await chrome.cookies.get({ url: 'https://steamcommunity.com/', name }))?.value ?? null;
  } catch {
    return null;
  }
}

/** The offset Steam's own pages set (cookie "timezoneOffset" = "<seconds east of UTC>,0"); null without it. */
export async function cookieOffset(): Promise<number | null> {
  const v = await cookie('timezoneOffset');
  if (!v) return null;
  const s = Number(decodeURIComponent(v).split(',')[0]);
  return Number.isFinite(s) ? s * 1000 : null;
}

export interface HistoryPage {
  rows: ParsedPage['rows'];
  cursor: HistoryCursor | null;
}

/** One page, from `cursor` back in time (null: from now). Throws when Steam fails. */
export async function fetchHistoryPage(steamId: string, appId: number, cursor: HistoryCursor | null): Promise<HistoryPage | 'throttled' | 'signed-out'> {
  const sessionId = await cookie('sessionid');
  if (!sessionId) return 'signed-out';
  const q = new URLSearchParams({ ajax: '1', l: 'english', sessionid: sessionId });
  q.append('app[]', String(appId));
  if (cursor) {
    q.set('cursor[time]', String(cursor.time));
    q.set('cursor[time_frac]', String(cursor.time_frac));
    q.set('cursor[s]', String(cursor.s));
  }
  const resp = await fetch(`https://steamcommunity.com/profiles/${steamId}/inventoryhistory/?${q}`, {
    credentials: 'include',
    headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
    signal: AbortSignal.timeout(30_000),
  });
  if (resp.status === 429) return 'throttled';
  if (resp.status === 401 || resp.status === 403) return 'signed-out';
  if (!resp.ok) throw new Error(`inventory history ${resp.status}`);
  const data = await resp.json().catch(() => null);
  if (!data || data.success === false || typeof data.html !== 'string') {
    // Steam answers a signed-out session with its login page or success:false.
    return 'signed-out';
  }
  return { rows: parseHistoryHtml(data.html, data.descriptions ?? {}, appId), cursor: data.cursor ?? null };
}
