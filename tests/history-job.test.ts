import { describe, expect, it } from 'vitest';
import { newJob, nextStretch, nextUpload, uploadDue, withPage, type HistoryJob, type HistoryMovement } from '../src/core/history-job';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 26, 12);
const ZONE = HOUR;

/** A Steam account: `n` moves, `gap` apart, two of them sharing each minute; 7 rows a page. */
function steam(n: number, gap: number) {
  const moves: HistoryMovement[] = Array.from({ length: n }, (_, i) => ({ t: NOW - HOUR - Math.floor(i / 2) * gap, n: `item ${i}`, d: i % 3 ? -1 : 1 }));
  const page = (cursor: { s: string } | null) => {
    const start = cursor ? Number(cursor.s) : 0;
    const part = moves.slice(start, start + 7);
    const more = start + 7 < moves.length;
    return {
      rows: part.map((m) => ({ local: m.t + ZONE, items: [{ n: m.n, d: m.d }] })),
      cursor: more ? { time: part[part.length - 1].t / 1000, time_frac: 0, s: String(start + 7) } : null,
    };
  };
  return { moves, page };
}

/** Runs a job to its end, against a server that replaces windows; `cut`: stored and reloaded after each page. */
function run(job: HistoryJob, page: ReturnType<typeof steam>['page'], failing: (upload: number) => boolean = () => false) {
  const windows: Array<[number, number]> = [];
  const firstAt: number[] = [];
  let stored: HistoryMovement[] = [];
  let tries = 0;
  for (let i = 0; i < 500; i++) {
    if (!job.read) job = withPage(job, page(job.cursor), null, NOW);
    job = JSON.parse(JSON.stringify(job));
    if (uploadDue(job)) {
      const up = nextUpload(job, null);
      if (up && failing(tries++)) {
        job = { ...job, sentPages: job.pages };
        continue;
      }
      if (up) {
        windows.push([up.from, up.to]);
        firstAt.push(job.pages);
        stored = [...stored.filter((m) => m.t < up.from || m.t > up.to), ...up.movements];
        job = up.after;
      }
      if (job.read) break;
    }
  }
  return { stored, windows, firstAt, job };
}
const key = (m: HistoryMovement) => `${m.t} ${m.n} ${m.d}`;

describe('history import', () => {
  const until = NOW - 90 * DAY;

  it('uploads every move once, in windows that touch, the newest after two pages', () => {
    const { moves, page } = steam(200, 5 * HOUR);
    const r = run(newJob('1', 730, { cursor: null, until }, null, NOW), page);
    expect(r.stored.map(key).sort()).toEqual(moves.filter((m) => m.t >= until).map(key).sort());
    expect(r.firstAt[0]).toBe(2);
    expect(r.windows[0][1]).toBe(NOW);
    r.windows.slice(1).forEach(([, to], i) => expect(to).toBe(r.windows[i][0] - 1));
    expect(r.windows[r.windows.length - 1][0]).toBe(until);
  });

  it('uploads a long history in few parts', () => {
    const { moves, page } = steam(1400, 2 * HOUR);
    const r = run(newJob('1', 730, { cursor: null, until }, null, NOW), page);
    expect(r.stored).toHaveLength(moves.filter((m) => m.t >= until).length);
    expect(r.windows.length).toBeLessThan(30);
  });

  it('loses nothing when an upload fails', () => {
    const { moves, page } = steam(120, 5 * HOUR);
    const r = run(newJob('1', 730, { cursor: null, until }, null, NOW), page, (n) => n % 2 === 0);
    expect(r.stored.map(key).sort()).toEqual(moves.map(key).sort());
  });

  it('covers an account without any move', () => {
    const r = run(newJob('1', 730, { cursor: null, until }, null, NOW), () => ({ rows: [], cursor: null }));
    expect(r.windows).toEqual([[until, NOW]]);
  });

  it('goes on with the older stretch, then is over', () => {
    const older = { cursor: { time: (NOW - 30 * DAY) / 1000, time_frac: 0, s: '0' }, until };
    const job = nextStretch(newJob('1', 730, { cursor: null, until: NOW - DAY }, older, NOW), NOW)!;
    expect([job.top, job.until, job.read]).toEqual([NOW - 30 * DAY, until, false]);
    expect(nextStretch(job, NOW)).toBeNull();
  });
});
