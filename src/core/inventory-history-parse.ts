/**
 * The pure half of the inventory history reader (inventory-history.ts): dates,
 * rows, time zone. No chrome API here, so the web app's tests can run it.
 */

export interface HistoryCursor {
  time: number;
  time_frac: number;
  s: string;
}

export interface ParsedPage {
  rows: Array<{ local: number; items: Array<{ n: string; d: number }> }>;
  cursor: HistoryCursor | null;
}

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/**
 * "30 Nov, 2026" + "2:41pm" (Steam's English format) as if it were UTC: the
 * real offset is applied afterwards (see offsetFrom). Null when unreadable.
 */
export function parseSteamDate(date: string, time: string): number | null {
  const d = /(\d{1,2})\s+([A-Za-z]{3})[a-z]*,?\s+(\d{4})/.exec(date) ?? null;
  const d2 = d ? null : /([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+(\d{4})/.exec(date);
  const day = d ? Number(d[1]) : d2 ? Number(d2[2]) : NaN;
  const mon = MONTHS[(d ? d[2] : d2 ? d2[1] : '').toLowerCase()];
  const year = d ? Number(d[3]) : d2 ? Number(d2[3]) : NaN;
  const tm = /(\d{1,2}):(\d{2})\s*([ap]m)?/i.exec(time);
  if (!Number.isFinite(day) || mon === undefined || !Number.isFinite(year) || !tm) return null;
  const pm = tm[3]?.toLowerCase() === 'pm';
  const h = tm[3] ? (Number(tm[1]) % 12) + (pm ? 12 : 0) : Number(tm[1]);
  return Date.UTC(year, mon, day, h, Number(tm[2]));
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', minus: '−', mdash: '—' };
const text = (html: string) =>
  html.replace(/<[^>]*>/g, '').replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (all, dec, hex, name) =>
    dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : ENTITIES[name.toLowerCase()] ?? all).trim();

interface Tag { classes: string[]; attrs: string; start: number; end: number }

/** The opening tags that carry a class, in order. */
function classTags(html: string): Tag[] {
  return [...html.matchAll(/<[a-z][a-z0-9]*\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi)].flatMap((m) => {
    const cls = attr(m[1], 'class');
    return cls ? [{ classes: cls.split(/\s+/), attrs: m[1], start: m.index, end: m.index + m[0].length }] : [];
  });
}

function attr(attrs: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attrs);
  return m ? m[1] ?? m[2] : null;
}

/** Steam writes the items that leave with a dash; which one depends on the page. */
const MINUS = /^[-\u2010-\u2015\u2212]$/;

interface Row {
  date: string;
  local: number | null;
  items: Array<{ n: string; d: number }>;
  /** "This trade was reversed on ..." */
  undone: boolean;
  /** "These items from a trade with ... were returned to their previous owners." */
  returned: boolean;
}

/**
 * Which way a returned item goes. Steam repeats the sign of the undone trade:
 * a dash in front of an item that came back. The opposite of the trade itself
 * when it is on the page, else of the sign shown.
 */
function wayBack(item: { n: string; d: number }, rows: Row[]): number {
  const first = rows.filter((r) => r.undone).flatMap((r) => r.items).find((it) => it.n === item.n);
  return -Math.sign((first ?? item).d);
}

type Descriptions = Record<string, Record<string, { market_hash_name?: string } | undefined> | undefined>;

/**
 * One page of history: its rows (local times, still to be shifted to UTC).
 * `descriptions` is Steam's descriptions object
 * ({ "730": { "<classid>_<instanceid>": {...} } }). Read tag by tag: the
 * background, which imports the history, has no DOMParser.
 */
export function parseHistoryHtml(html: string, descriptions: Descriptions, appId = 730): ParsedPage['rows'] {
  const tags = classTags(html);
  const rows: ParsedPage['rows'] = [];
  let row: Row | null = null;
  const all: Row[] = [];
  let dir = 0;
  tags.forEach((tag, i) => {
    const has = (c: string) => tag.classes.includes(c);
    // The text up to the next tag, whatever it is.
    const own = () => text(html.slice(tag.end, html.indexOf('<', tag.end) < 0 ? undefined : html.indexOf('<', tag.end)));
    if (has('tradehistoryrow')) {
      const next = tags.findIndex((t, k) => k > i && t.classes.includes('tradehistoryrow'));
      const said = text(html.slice(tag.end, next < 0 ? undefined : tags[next].start));
      row = { date: '', local: null, items: [], undone: /trade was reversed/i.test(said), returned: /returned to their previous owners/i.test(said) };
      all.push(row);
      dir = 0;
    } else if (!row) return;
    else if (has('tradehistory_date')) row.date = own();
    else if (has('tradehistory_timestamp')) row.local = parseSteamDate(row.date, own());
    else if (has('tradehistory_items')) dir = 0;
    else if (has('tradehistory_items_plusminus')) {
      const sign = own();
      dir = sign === '+' ? 1 : MINUS.test(sign) ? -1 : 0;
    } else if (has('history_item') && dir && attr(tag.attrs, 'data-appid') === String(appId)) {
      const key = `${attr(tag.attrs, 'data-classid')}_${attr(tag.attrs, 'data-instanceid') ?? '0'}`;
      const next = tags[i + 1];
      const label = next?.classes.includes('history_item_name') ? text(html.slice(next.end, html.indexOf('</', next.end))) : '';
      const name = descriptions?.[appId]?.[key]?.market_hash_name ?? label;
      const amount = Number(attr(tag.attrs, 'data-amount') ?? '1');
      if (name) row.items.push({ n: String(name), d: dir * (Number.isFinite(amount) && amount > 0 ? amount : 1) });
    }
  });
  for (const r of all) {
    if (r.local === null || !r.items.length) continue;
    const items = r.returned ? r.items.map((it) => ({ n: it.n, d: Math.abs(it.d) * wayBack(it, all) })) : r.items;
    rows.push({ local: r.local, items });
  }
  return rows;
}

/**
 * Steam prints times in the account's time zone. The cursor to the next page
 * is the exact UTC second of the page's oldest row: their difference is the
 * offset, rounded to a quarter hour. Null when it does not look like one.
 */
export function offsetFrom(oldestLocal: number, cursorTime: number): number | null {
  const q = 15 * 60_000;
  const off = Math.round((oldestLocal - cursorTime * 1000) / q) * q;
  return Math.abs(off) <= 14 * 3_600_000 ? off : null;
}

/**
 * The time zone Steam printed the history in. Each page whose cursor gives
 * the exact time of its oldest row yields a calibration; two that agree are
 * trusted. Otherwise Steam's own timezoneOffset cookie, otherwise the one
 * calibration there is.
 */
export function chooseOffset(calibrations: number[], cookieOffset: number | null): number {
  const counts = new Map<number, number>();
  for (const c of calibrations) counts.set(c, (counts.get(c) ?? 0) + 1);
  const [mode, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? [0, 0];
  if (n >= 2) return mode;
  if (cookieOffset !== null) return cookieOffset;
  return n === 1 ? mode : 0;
}
