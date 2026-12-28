/**
 * The state of one Steam history import, and what each page changes in it.
 * Pure: no chrome API, no network (history-import.ts does those).
 *
 * Pages come newest first. What is read is uploaded in windows that touch
 * each other, so the newest moves show within seconds and an import cut
 * anywhere carries on from its cursor.
 */
import { chooseOffset, offsetFrom, type HistoryCursor, type ParsedPage } from './inventory-history-parse';

export interface HistoryMovement {
  /** ms */
  t: number;
  /** market hash name */
  n: string;
  /** +count in, −count out */
  d: number;
}

/** A stretch of history to read, newest to oldest. */
export interface Segment {
  /** Null: from now. */
  cursor: HistoryCursor | null;
  until: number;
}

export interface HistoryJob extends Segment {
  steamId: string;
  appId: number;
  /** End of what is still to upload (ms). */
  top: number;
  /** Rows read and not uploaded yet, in the account's local time. */
  rows: Array<{ local: number; n: string; d: number }>;
  calibrations: number[];
  /** The time zone, fixed at the first upload. */
  offset: number | null;
  pages: number;
  sentPages: number;
  /** Uploads done: the panel fetches the curve again at each. */
  sent: number;
  /** 0..1 of the stretch. */
  share: number;
  /** This stretch is read to its end; only its upload may be missing. */
  read: boolean;
  /** The older stretch, when an earlier import had stopped short. */
  then: Segment | null;
  throttles: number;
  /** Not before (ms): Steam or the site asked to wait. */
  notBefore: number;
  signedOut: boolean;
}

export function newJob(steamId: string, appId: number, first: Segment, then: Segment | null, now: number): HistoryJob {
  return {
    ...first, steamId, appId, then,
    top: first.cursor ? first.cursor.time * 1000 : now,
    rows: [], calibrations: [], offset: null, pages: 0, sentPages: 0, sent: 0, share: 0, read: false, throttles: 0, notBefore: 0, signedOut: false,
  };
}

/** The job with one more page read. */
export function withPage(job: HistoryJob, page: { rows: ParsedPage['rows']; cursor: HistoryCursor | null }, cookieOffset: number | null, now: number): HistoryJob {
  const rows = [...job.rows, ...page.rows.flatMap((r) => r.items.map((it) => ({ local: r.local, n: it.n, d: it.d })))];
  const calibration = page.cursor && page.rows.length ? offsetFrom(Math.min(...page.rows.map((r) => r.local)), page.cursor.time) : null;
  const calibrations = calibration === null ? job.calibrations : [...job.calibrations, calibration];
  const oldest = page.cursor ? page.cursor.time * 1000 : job.until;
  const start = Math.max(now, job.top);
  return {
    ...job,
    rows,
    calibrations,
    offset: job.offset ?? (job.sent ? chooseOffset(calibrations, cookieOffset) : null),
    cursor: page.cursor ?? job.cursor,
    pages: job.pages + 1,
    share: Math.min(1, Math.max(job.share, (start - oldest) / (start - job.until || 1))),
    // The same cursor twice would read the same page for ever.
    read: !page.cursor || oldest < job.until || page.cursor.time === job.cursor?.time && page.cursor.s === job.cursor?.s,
    throttles: 0,
    notBefore: 0,
    signedOut: false,
  };
}

/** Whether to upload now: after two pages, then less and less often (each upload makes the server draw the curve again). */
export const uploadDue = (job: HistoryJob) => job.read || job.pages - job.sentPages >= Math.min(10, Math.max(2, Math.floor(job.pages / 2)));

export interface Upload {
  from: number;
  to: number;
  movements: HistoryMovement[];
  /** The job once this is uploaded. */
  after: HistoryJob;
}

/**
 * What can be uploaded. The oldest minute read is kept back unless the
 * stretch is over: the rest of it may be on the next page.
 */
export function nextUpload(job: HistoryJob, cookieOffset: number | null): Upload | null {
  const offset = job.offset ?? chooseOffset(job.calibrations, cookieOffset);
  const all = job.rows.map((r) => ({ local: r.local, t: r.local - offset, n: r.n, d: r.d }));
  const oldest = Math.min(...all.map((m) => m.t));
  const from = job.read ? job.until : oldest + 60_000;
  if (!(from < job.top)) return null;
  return {
    from,
    to: job.top,
    movements: all.filter((m) => m.t >= from && m.t <= job.top).map(({ t, n, d }) => ({ t, n, d })),
    after: { ...job, offset, top: from - 1, rows: job.read ? [] : all.filter((m) => m.t < from).map(({ local, n, d }) => ({ local, n, d })), sentPages: job.pages, sent: job.sent + 1 },
  };
}

/** The job on its next stretch; null when there is none left. */
export function nextStretch(job: HistoryJob, now: number): HistoryJob | null {
  if (!job.then) return null;
  return { ...newJob(job.steamId, job.appId, job.then, null, now), offset: job.offset, sent: job.sent, pages: job.pages, sentPages: job.pages };
}
