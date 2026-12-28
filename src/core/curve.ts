/**
 * The geometry of the value curve, without a DOM. The trend is smoothed on
 * the value the inventory would have had with every item kept; what left is
 * then taken off as one soft slope centred on its moment, so the line never
 * falls off a cliff. An item coming in fills the gap left by the last ones
 * gone, so the cubes never pile up, however much someone trades.
 *
 * Everything drawn is told relative to the line (a gap's height over it, a
 * picture's lift above it): when the line glides to another period, blend()
 * moves the cubes and the pictures with it, frame by frame.
 */
import { worth, type InventoryMove } from './moves';
import type { ValueNote } from './value-recorder';

export type Pt = readonly [number, number];

interface Drop {
  key: string;
  /** ms */
  at: number;
  /** [time, EUR]: value gone (+) or made up for (−) from that time on. */
  steps: Array<[number, number]>;
}

export interface Gap {
  key: string;
  at: number;
  /** Height in pixels over the line (or over the gap below it) at each of its points. */
  h: number[];
}

export interface Mark {
  /** The moves it stands for, oldest first. */
  keys: string[];
  /** When they happened (ms): its place is theirs, whatever the period. */
  ats: number[];
  x: number;
  /** How far above the line its foot is. */
  lift: number;
  opacity: number;
}

export interface CurveShape {
  line: Pt[];
  /** Oldest first: the first is the top one. */
  gaps: Gap[];
  marks: Mark[];
  /** Where each move of the period is, for the one being read. */
  xOf: (at: number) => number;
}

const HOUR_MS = 3_600_000;
/** Room for the dot and its halo on the right, air above and below the line. */
export const CURVE_RIGHT = 14;
const TOP = 18;
/** Room above the line for the pictures of what left. */
const TOP_WITH_DROPS = 46;
const BOTTOM = 22;
const CONTROL_POINTS = 16;
const PER_SEGMENT = 6;
/** A drop is a slope this wide, in pixels: half before its moment, half after. */
const DROP_PX = 104;
/** A move gets a picture when it changes the value by this share, and by this much (EUR). */
const MARK_SHARE = 0.04;
const MARK_EUR = 2;
/** Two marks closer than this become one: room for two pictures and a little air. */
const MARK_PX = 70;
/** Half a mark: it is never drawn closer to an edge. */
export const MARK_HALF = 36;

/** One point per bucket (its last value), and the latest value. */
function bucketed(notes: ValueNote[], bucketMs: number): ValueNote[] {
  const byDay = new Map<number, ValueNote>();
  for (const n of notes) byDay.set(Math.floor(n.t / bucketMs), n);
  const out = [...byDay.values()];
  const last = notes[notes.length - 1];
  if (last && out[out.length - 1] !== last) out.push(last);
  return out;
}

/**
 * The bucketed values evened out (7-point centred average) and thinned to
 * about 8 points, so the line reads as a trend. First and last stay real.
 */
function controlPoints(points: ValueNote[]): ValueNote[] {
  if (points.length < 4) return points;
  const avg = points.map((p, i) => {
    const r = Math.min(3, i, points.length - 1 - i);
    let sum = 0;
    for (let k = i - r; k <= i + r; k++) sum += points[k].v;
    return { t: p.t, v: sum / (2 * r + 1) };
  });
  const step = Math.max(1, Math.round(avg.length / 8));
  const out = avg.filter((_, i) => i % step === 0);
  out[0] = points[0];
  if (out[out.length - 1].t === avg[avg.length - 1].t) out.pop();
  out.push(points[points.length - 1]);
  return out;
}

/** The polyline through `pts` (x ascending) read at `n` evenly spaced x from 0 to `width`. */
function resample(pts: ReadonlyArray<Pt>, width: number, n: number): Pt[] {
  const out: Pt[] = [];
  let j = 0;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * width;
    while (j < pts.length - 2 && pts[j + 1][0] < x) j++;
    const [ax, ay] = pts[j];
    const [bx, by] = pts[Math.min(j + 1, pts.length - 1)];
    const k = bx > ax ? Math.min(1, Math.max(0, (x - ax) / (bx - ax))) : 0;
    out.push([x, ay + (by - ay) * k]);
  }
  return out;
}

/**
 * A clamped uniform cubic B-spline through the control points, sampled:
 * curvature continuous everywhere, starting and ending exactly on the first
 * and last points. Always the same number of points for the same `pts` count,
 * so two curves can glide into each other.
 */
function sampleSpline(pts: ReadonlyArray<Pt>): Pt[] {
  const p = [pts[0], pts[0], ...pts, pts[pts.length - 1], pts[pts.length - 1]];
  const out: Pt[] = [pts[0]];
  for (let i = 0; i + 3 < p.length; i++) {
    for (let k = 1; k <= PER_SEGMENT; k++) {
      const u = k / PER_SEGMENT;
      const w = [(1 - u) ** 3 / 6, (3 * u ** 3 - 6 * u ** 2 + 4) / 6, (-3 * u ** 3 + 3 * u ** 2 + 3 * u + 1) / 6, u ** 3 / 6];
      out.push([
        w[0] * p[i][0] + w[1] * p[i + 1][0] + w[2] * p[i + 2][0] + w[3] * p[i + 3][0],
        w[0] * p[i][1] + w[1] * p[i + 1][1] + w[2] * p[i + 2][1] + w[3] * p[i + 3][1],
      ]);
    }
  }
  return out;
}

/** What a drop still takes off the value at `t`. */
function goneAt(drop: Drop, t: number): number {
  return Math.max(0, drop.steps.reduce((s, [at, v]) => (at <= t ? s + v : s), 0));
}

const meanX = (ats: number[], xOf: (at: number) => number) => ats.reduce((s, at) => s + xOf(at), 0) / ats.length;

/** Where a mark at `x` is drawn, whole, in a box this wide. */
export const inBox = (x: number, width: number) => Math.min(width - MARK_HALF, Math.max(MARK_HALF, x));

/** The pictures of the period: the biggest moments, at most `max`, and always the move being read. */
export function pickMarks(moves: InventoryMove[], total: number, xOf: (at: number) => number, width: number, max: number, reading: string | null): InventoryMove[][] {
  const size = (m: InventoryMove) => Math.abs(worth(m));
  const big = moves.filter((m) => size(m) >= Math.max(MARK_EUR, total * MARK_SHARE)).sort((a, b) => a.at - b.at);
  const near = (list: InventoryMove[]) => {
    const groups: InventoryMove[][] = [];
    for (const m of list) {
      const last = groups[groups.length - 1];
      if (last && inBox(xOf(m.at), width) - inBox(meanX(last.map((x) => x.at), xOf), width) < MARK_PX) last.push(m);
      else groups.push([m]);
    }
    return groups;
  };
  const weight = (g: InventoryMove[]) => Math.max(...g.map(size));
  const kept = new Set(near(big).sort((a, b) => weight(b) - weight(a)).slice(0, max).flat());
  const read = moves.find((m) => m.key === reading);
  if (read) kept.add(read);
  return near([...kept].sort((a, b) => a.at - b.at));
}

/** What left, less what came in since: the newest gap is filled first. */
function dropsOf(moves: InventoryMove[], marked: Set<InventoryMove>): Drop[] {
  const drops: Array<Drop & { left: number }> = [];
  for (const m of [...moves].sort((a, b) => a.at - b.at)) {
    const v = worth(m);
    if (v < 0 && marked.has(m)) drops.push({ key: m.key, at: m.at, steps: [[m.at, -v]], left: -v });
    let rest = v;
    for (let i = drops.length - 1; i >= 0 && rest > 0; i--) {
      const filled = Math.min(rest, drops[i].left);
      if (!filled) continue;
      drops[i].steps.push([m.at, -filled]);
      drops[i].left -= filled;
      rest -= filled;
    }
  }
  return drops;
}

export interface CurveInput {
  notes: ValueNote[];
  moves: InventoryMove[];
  bucketMs: number;
  width: number;
  height: number;
  /** The move being read: it has its mark even when small. */
  reading?: string | null;
}

/** Null with fewer than two points: nothing to draw yet. */
export function buildCurve({ notes: raw, moves: allMoves, bucketMs, width, height, reading = null }: CurveInput): CurveShape | null {
  if (raw.length < 2) return null;
  const from = raw[0].t;
  const to = raw[raw.length - 1].t;
  const W = width - CURVE_RIGHT;
  const moves = allMoves.filter((m) => m.at > from && m.at <= to + HOUR_MS);
  const xOf = (t: number) => Math.min(W, Math.max(0, ((t - from) / (to - from || 1)) * W));
  const groups = pickMarks(moves, raw[raw.length - 1].v, xOf, width, width < 360 ? 3 : 4, reading);
  const drops = dropsOf(moves, new Set(groups.flat()));

  // A point carries the value at the last instant of its hour (hourlyPoints, server side).
  const kept = raw.map((n) => ({ t: n.t, v: n.v + drops.reduce((s, d) => s + goneAt(d, n.t + HOUR_MS - 1), 0) }));
  const notes = controlPoints(bucketed(kept, bucketMs));
  if (notes.length < 2) return null;
  // The first bucket is drawn from the left edge, so that a time has one place whatever the period.
  notes[0] = { t: from, v: notes[0].v };

  const base = sampleSpline(resample(notes.map((n) => [xOf(n.t), n.v] as const), W, CONTROL_POINTS));
  const slope = Math.min(DROP_PX, W);
  const eased = (x: number, moment: number) => {
    // Kept whole inside the box: the line starts and ends on real values.
    const start = Math.min(W - slope, Math.max(0, moment - slope / 2));
    const k = Math.min(1, Math.max(0, (x - start) / slope));
    return k * k * k * (k * (6 * k - 15) + 10);
  };
  // Each drop's share at each x; the line is the trend minus all of them.
  const gone = drops.map((d) => base.map(([x]) => Math.max(0, d.steps.reduce((s, [at, v]) => s + v * eased(x, xOf(at)), 0))));
  const line = base.map(([, v], k) => v - gone.reduce((s, g) => s + g[k], 0));

  const values = [...line, ...base.map(([, v]) => v)];
  const max = Math.max(...values);
  const min = Math.min(...values);
  const mid = (min + max) / 2;
  // At least ±3 % of the value top to bottom: a 0.5 % wobble stays a wobble.
  const half = Math.max((max - min) / 2, mid * 0.03) || 1;
  const top = groups.length ? TOP_WITH_DROPS : TOP;
  const scale = (height - top - BOTTOM) / (half * 2);
  const pts = line.map((v, k): Pt => [base[k][0], top + (mid + half - v) * scale]);
  const gaps = drops.map((d, n) => ({ key: d.key, at: d.at, h: gone[n].map((g) => g * scale) }));

  const marks = groups.map((g): Mark => {
    const [keys, ats] = [g.map((m) => m.key), g.map((m) => m.at)];
    const x = meanX(ats, xOf);
    return { keys, ats, x, lift: liftAt(pts, gaps, keys, x), opacity: 1 };
  });
  return { line: pts, gaps, marks, xOf };
}

/** How far above the line a mark stands: on top of its own cubes, and of those under them. */
function liftAt(line: Pt[], gaps: Gap[], keys: string[], x: number): number {
  const first = gaps.findIndex((g) => keys.includes(g.key));
  if (first < 0) return 0;
  return yAt(line.map(([px], k) => [px, gaps.slice(first).reduce((s, g) => s + g.h[k], 0)] as const), x);
}

/** The height of a polyline (x ascending) at `x`. */
export function yAt(pts: ReadonlyArray<Pt>, x: number): number {
  const i = pts.findIndex(([px]) => px >= x);
  if (i < 0) return pts[pts.length - 1][1];
  if (i === 0) return pts[0][1];
  const [ax, ay] = pts[i - 1];
  const [bx, by] = pts[i];
  return bx > ax ? ay + ((by - ay) * (x - ax)) / (bx - ax) : by;
}

/** Each gap as an area: its dashed top and its foot, from the line up. Empty stretches are left out. */
export function gapAreas({ line, gaps }: Pick<CurveShape, 'line' | 'gaps'>): Array<{ key: string; top: Pt[]; bottom: Pt[] }> {
  let foot = line;
  const out: Array<{ key: string; top: Pt[]; bottom: Pt[] }> = [];
  for (const g of [...gaps].reverse()) {
    const top = foot.map(([x, y], k): Pt => [x, y - g.h[k]]);
    const on = g.h.map((h, k) => (h > 0.4 ? k : -1)).filter((k) => k >= 0);
    if (on.length) {
      const [a, b] = [Math.max(0, on[0] - 1), Math.min(line.length, on[on.length - 1] + 2)];
      out.push({ key: g.key, top: top.slice(a, b), bottom: foot.slice(a, b) });
    }
    foot = top;
  }
  return out.reverse();
}

const mix = (a: number, b: number, k: number) => a + (b - a) * k;

/**
 * The curve on its way from one shape to another (k from 0 to 1). A new gap
 * grows out of the line and an old one sinks into it. A picture travels to
 * its moment's place in the new period, standing on the cubes or the line as
 * they are at that frame; when the group it stands for changes, one fades out
 * before the other comes in, so none ever swaps its content.
 */
export function blend(from: CurveShape, to: CurveShape, k: number): CurveShape {
  if (k >= 1 || from.line.length !== to.line.length) return to;
  const flat = to.line.map(() => 0);
  const gaps = [...new Map([...from.gaps, ...to.gaps].map((g) => [g.key, g])).values()].sort((a, b) => a.at - b.at).map((g) => {
    const a = from.gaps.find((x) => x.key === g.key)?.h ?? flat;
    const b = to.gaps.find((x) => x.key === g.key)?.h ?? flat;
    return { ...g, h: b.map((v, i) => mix(a[i], v, k)) };
  });
  const line = to.line.map(([x, y], i): Pt => [mix(from.line[i][0], x, k), mix(from.line[i][1], y, k)]);
  const xOf = (at: number) => mix(from.xOf(at), to.xOf(at), k);
  const id = (m: Mark) => m.keys.join();
  const [was, is] = [from.marks.map(id), to.marks.map(id)];
  const at = (m: Mark, opacity: number): Mark => {
    const x = meanX(m.ats, xOf);
    return { ...m, x, lift: liftAt(line, gaps, m.keys, x), opacity };
  };
  const marks = [
    ...from.marks.filter((m) => !is.includes(id(m))).map((m) => at(m, m.opacity * Math.max(0, 1 - 2 * k))),
    ...to.marks.map((m) => at(m, was.includes(id(m)) ? mix(from.marks[was.indexOf(id(m))].opacity, 1, k) : Math.max(0, 2 * k - 1))),
  ].filter((m) => m.opacity > 0.02);
  return { line, gaps, marks, xOf };
}

export const polyline = (pts: ReadonlyArray<Pt>) => pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('');
