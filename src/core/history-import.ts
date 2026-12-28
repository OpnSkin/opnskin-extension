/**
 * Reads the Steam inventory history the server lacks, in the background: the
 * panel can be closed. One page every 3 seconds, uploaded as it goes
 * (history-job.ts). The job is stored after each page, and an alarm picks it
 * up when the browser has put the background to sleep or was closed.
 */
import { ApiError, apiPost } from '../api/opnskin-client';
import { cookieOffset, fetchHistoryPage } from './inventory-history';
import { newJob, nextStretch, nextUpload, uploadDue, withPage, type HistoryJob } from './history-job';
import { accountKey, CS2, followedGames } from './shown-game';
import { fetchSeries, historyMissing, markHistoryEnded, serverKeeps } from './value-sync';
import { browserSteamId } from './value-recorder';

export const HISTORY_ALARM = 'opnskin-history';
const JOB_PREFIX = 'opnskin_value_job:';
const PAGE_GAP_MS = 3_000;
const MINUTE = 60_000;
/** The site or Steam wants a sign-in first. */
const SIGNED_OUT_WAIT_MS = 10 * MINUTE;

export const historyJobKey = (steamId: string, appId: number) => JOB_PREFIX + accountKey(steamId, appId);

async function readJob(key: string): Promise<HistoryJob | null> {
  return ((await chrome.storage.local.get(key))[key] as HistoryJob | undefined) ?? null;
}
const saveJob = (job: HistoryJob) => chrome.storage.local.set({ [historyJobKey(job.steamId, job.appId)]: job });

/** The game asked for last goes first. */
let front = CS2;

/** Starts, or carries on, the import of one game. Quiet when nothing is missing or nobody is signed in. */
export async function importHistory(appId: number): Promise<void> {
  const steamId = await browserSteamId();
  if (!steamId || !(await serverKeeps(appId))) return;
  front = appId;
  const job = await readJob(historyJobKey(steamId, appId));
  if (job) {
    // Asked again after a sign-in: no need to wait for the next try.
    if (job.signedOut) await saveJob({ ...job, notBefore: 0 });
  } else {
    const view = (await fetchSeries(7, appId))?.series;
    if (!view) return;
    const [first, then] = await historyMissing(steamId, view, appId);
    if (!first) return;
    await saveJob(newJob(steamId, appId, first, then ?? null, Date.now()));
  }
  // Half a minute is the shortest alarm Chrome allows.
  await chrome.alarms.create(HISTORY_ALARM, { periodInMinutes: 0.5 });
  runHistoryJobs().catch(() => {});
}

/** How often the background looks for new history by itself; the panel asks each time it opens. */
const EVERY_MS = 30 * MINUTE;
const ASKED_KEY = 'opnskin_value_hist_asked';

/** Stored, not kept in memory: the browser stops the background between two alarms. */
export async function importHistoryWhenDue(appId: number): Promise<void> {
  const asked = ((await chrome.storage.local.get(ASKED_KEY))[ASKED_KEY] as Record<string, number> | undefined) ?? {};
  if (Date.now() - (asked[appId] ?? 0) < EVERY_MS) return;
  await chrome.storage.local.set({ [ASKED_KEY]: { ...asked, [appId]: Date.now() } });
  await importHistory(appId);
}

let running = false;

/** Reads on until nothing is left to do now. */
export async function runHistoryJobs(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const steamId = await browserSteamId();
      const keys = steamId ? [CS2, ...(await followedGames()), front].map((app) => historyJobKey(steamId, app)) : [];
      const jobs = Object.values(await chrome.storage.local.get(keys)) as HistoryJob[];
      if (!jobs.length) {
        await chrome.alarms.clear(HISTORY_ALARM);
        return;
      }
      const ready = jobs.filter((j) => j.notBefore <= Date.now());
      const job = ready.find((j) => j.appId === front) ?? ready[0];
      if (!job) return; // the alarm comes back
      const next = await step(job);
      if (next) await saveJob(next);
      else await chrome.storage.local.remove(historyJobKey(job.steamId, job.appId));
      await new Promise((r) => setTimeout(r, PAGE_GAP_MS));
    }
  } finally {
    running = false;
  }
}

/** One page and its upload when due. Null: the import is over. */
async function step(before: HistoryJob): Promise<HistoryJob | null> {
  let job = before;
  const offset = await cookieOffset();
  if (!job.read) {
    const page = await fetchHistoryPage(job.steamId, job.appId, job.cursor).catch(() => 'throttled' as const);
    if (page === 'signed-out') return { ...job, signedOut: true, notBefore: Date.now() + SIGNED_OUT_WAIT_MS };
    if (page === 'throttled') return { ...job, throttles: job.throttles + 1, notBefore: Date.now() + MINUTE * Math.min(15, 2 ** job.throttles) };
    job = withPage(job, page, offset, Date.now());
  }
  if (!uploadDue(job)) return job;
  const up = nextUpload(job, offset);
  if (up) {
    try {
      await apiPost('/api/extension/value/history', { steamId: job.steamId, appId: job.appId, from: Math.round(up.from), to: Math.round(up.to), movements: up.movements });
      job = up.after;
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0;
      if (status === 400 || status === 409) return null; // refused for good: another user's account, or unreadable
      // Kept, and sent with the next pages; once all is read, tried again in a minute.
      const wait = status === 401 || status === 403 ? SIGNED_OUT_WAIT_MS : job.read ? MINUTE : 0;
      return { ...job, sentPages: job.pages, notBefore: Date.now() + wait };
    }
  }
  if (!job.read) return job;
  const next = nextStretch(job, Date.now());
  if (!next) await markHistoryEnded(job.steamId, job.appId);
  return next;
}
