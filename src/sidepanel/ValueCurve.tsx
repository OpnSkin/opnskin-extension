/**
 * The wallet's value curve. Where it drops because items left, the gap to
 * what the inventory would be worth is filled with cubes under a dashed line;
 * the biggest moves have their pictures, and a click explains them (Moves.tsx).
 * Line, cubes and pictures are one shape (core/curve.ts), animated as one.
 */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { blend, buildCurve, gapAreas, inBox, MARK_HALF, polyline, yAt, type CurveShape } from '../core/curve';
import { worth, type InventoryMove } from '../core/moves';
import type { ValueNote } from '../core/value-recorder';
import { moveName } from './Moves';

/** Two periods of a gentle wave, drawn twice as wide as the box: sliding it by half loops seamlessly. */
const WAVE = (() => {
  const W = 380, H = 150, mid = 82;
  const pts: string[] = [];
  for (let x = 0; x <= W * 2; x += 4) {
    const y = mid + Math.sin((x / W) * Math.PI * 2) * 16 + Math.sin((x / W) * Math.PI * 4 + 1) * 6;
    pts.push(`${x ? 'L' : 'M'}${x} ${y.toFixed(1)}`);
  }
  const line = pts.join(' ');
  return { line, area: `${line} L${W * 2} ${H} L0 ${H}Z` };
})();

function WaveCurve() {
  return (
    <svg class="chart chart-wave" viewBox="0 0 380 150" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="wash-w" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stop-color="hsl(225 87% 53%)" stop-opacity=".22" />
          <stop offset="1" stop-color="hsl(225 87% 53%)" stop-opacity="0" />
        </linearGradient>
        <linearGradient id="fade-w" x1="0" x2="1" y1="0" y2="0">
          <stop offset="0" stop-color="#fff" stop-opacity="0" />
          <stop offset=".18" stop-color="#fff" stop-opacity="1" />
          <stop offset=".82" stop-color="#fff" stop-opacity="1" />
          <stop offset="1" stop-color="#fff" stop-opacity="0" />
        </linearGradient>
        <mask id="mask-w"><rect width="380" height="150" fill="url(#fade-w)" /></mask>
      </defs>
      <g mask="url(#mask-w)">
        <g class="wave-roll">
          <path d={WAVE.area} fill="url(#wash-w)" />
          <path d={WAVE.line} fill="none" stroke="hsl(225 87% 60%)" stroke-opacity=".7" stroke-width="2" vector-effect="non-scaling-stroke" />
        </g>
      </g>
    </svg>
  );
}

/** The box the curve is drawn in, in real pixels (so nothing is stretched). */
function useBox(): [(el: SVGSVGElement | null) => void, { w: number; h: number }] {
  const [el, setEl] = useState<SVGSVGElement | null>(null);
  const [box, setBox] = useState({ w: 380, h: 140 });
  useEffect(() => {
    if (!el) return;
    const ro = new ResizeObserver(([e]) => {
      const { width, height } = e.contentRect;
      if (width > 0 && height > 0) setBox({ w: Math.round(width), h: Math.round(height) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, box];
}

/** How long the curve takes to glide to a new shape. */
export const MORPH_MS = 560;

export const easeInOut = (k: number) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);

/**
 * The shape to draw: the target at first, then, when it changes (another
 * period, a refresh, a move opened), a glide of everything from what is on
 * screen to the new one.
 */
function useMorph(target: CurveShape | null): CurveShape | null {
  const [shown, setShown] = useState(target);
  const current = useRef(target);
  const key = target && JSON.stringify([target.line.map(([, y]) => Math.round(y * 10)), target.line.at(-1), target.marks]);
  useEffect(() => {
    const from = current.current;
    const put = (shape: CurveShape | null) => {
      current.current = shape;
      setShown(shape);
    };
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    // Another width (the panel resized): nothing to glide from.
    if (!from || !target || reduce || from.line.at(-1)![0] !== target.line.at(-1)![0]) return put(target);
    let raf = 0;
    const t0 = performance.now();
    const step = (now: number) => {
      const k = Math.min(1, Math.max(0, (now - t0) / MORPH_MS));
      put(blend(from, target, easeInOut(k)));
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [key]);
  return shown;
}

/** How high over the line a picture sits. */
const TILE_UP = 36;

function MarkTiles({ moves }: { moves: InventoryMove[] }) {
  const pics = moves.flatMap((m) => {
    const came = worth(m) > 0;
    return (came ? m.in : m.out).items.map((i) => ({ image: i.image, came }));
  });
  const shown = pics.length > 2 ? pics.slice(0, 1) : pics;
  const rest = pics.length - shown.length;
  return (
    <>
      {shown.map((p) => <span class={p.came ? 'came' : ''}>{p.image && <img src={p.image} alt="" />}</span>)}
      {rest > 0 && <span class="num">+{rest}</span>}
    </>
  );
}

/** The value curve: a soft line with a glow, its wash, the value of now, and the biggest moves. */
export function Curve({ notes, bucketMs, moves, open, onOpen }: {
  notes: ValueNote[];
  bucketMs: number;
  moves: InventoryMove[];
  /** The moves explained right now (their keys), or none. */
  open: string[];
  onOpen: (keys: string[]) => void;
}) {
  const [ref, { w: W, h: H }] = useBox();
  const reading = open.length === 1 ? open[0] : null;
  const target = useMemo(() => buildCurve({ notes, moves, bucketMs, width: W, height: H, reading }), [notes, moves, bucketMs, W, H, reading]);
  // Called on every render (hooks keep their order), before the wave's early return.
  const shape = useMorph(target);
  const byKey = useMemo(() => new Map(moves.map((m) => [m.key, m])), [moves]);
  // Fewer than two points yet (just installed, Steam not read yet): a soft wave rolling across.
  if (!target || !shape) return <WaveCurve />;
  const line = polyline(shape.line);
  const [lx, ly] = shape.line[shape.line.length - 1];
  const read = reading ? byKey.get(reading) : undefined;
  const pick = read && target.marks.some((m) => m.keys.includes(read.key)) ? shape.xOf(read.at) : null;
  return (
    <div class={`chart-box ${open.length ? 'picked' : ''}`}>
      <svg ref={ref} class="chart" viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
        <defs>
          <linearGradient id="c-wash" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stop-color="hsl(225 87% 53%)" stop-opacity=".34" />
            <stop offset=".6" stop-color="hsl(225 87% 53%)" stop-opacity=".07" />
            <stop offset="1" stop-color="hsl(225 87% 53%)" stop-opacity="0" />
          </linearGradient>
          {/* The line comes out of the dark on the left, full strength from a third in. */}
          <linearGradient id="c-stroke" x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stop-color="hsl(225 87% 62%)" stop-opacity=".15" />
            <stop offset=".35" stop-color="hsl(225 87% 62%)" stop-opacity="1" />
            <stop offset="1" stop-color="hsl(225 90% 70%)" stop-opacity="1" />
          </linearGradient>
          <linearGradient id="c-fade" x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stop-color="#fff" stop-opacity="0" />
            <stop offset=".25" stop-color="#fff" stop-opacity="1" />
          </linearGradient>
          <mask id="c-mask"><rect width={W} height={H} fill="url(#c-fade)" /></mask>
          <filter id="c-glow" x="-10%" y="-50%" width="120%" height="200%">
            <feGaussianBlur stdDeviation="4" />
          </filter>
          <pattern id="c-cubes" width="8" height="8" patternUnits="userSpaceOnUse">
            <rect x="1" y="1" width="6" height="6" rx="1.5" fill="hsl(225 45% 58%)" fill-opacity=".55" />
          </pattern>
        </defs>
        {/* Uncovered from the left when it first appears, all of it at once. */}
        <g class="curve-reveal">
          <rect width={W} height={H} fill="none" />
          <path d={`${line}L${lx} ${H}L${shape.line[0][0]} ${H}Z`} fill="url(#c-wash)" mask="url(#c-mask)" />
          {gapAreas(shape).map((g) => (
            <g key={g.key} class={`gone ${open.includes(g.key) ? 'on' : ''}`}>
              <path class="gone-cubes" d={`${polyline(g.top)}${polyline([...g.bottom].reverse()).replace('M', 'L')}Z`} fill="url(#c-cubes)" />
              <path class="gone-top" d={polyline(g.top)} fill="none" stroke="hsl(225 45% 58%)" stroke-width="1.5" stroke-dasharray="3 4" />
            </g>
          ))}
          <path d={line} fill="none" stroke="hsl(225 87% 55%)" stroke-opacity=".45" stroke-width="6" filter="url(#c-glow)" stroke-linecap="round" />
          <path d={line} fill="none" stroke="url(#c-stroke)" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" />
        </g>
        <circle class="curve-halo" cx={lx} cy={ly} r="9" fill="hsl(225 87% 60%)" />
        <circle class="curve-dot" cx={lx} cy={ly} r="4" fill="#fff" stroke="hsl(225 87% 55%)" stroke-width="2.5" />
        {pick !== null && (
          <g class="pick">
            <path d={`M${pick} ${yAt(shape.line, pick)}V${H}`} stroke="hsl(225 87% 60%)" stroke-width="1.5" />
            <circle cx={pick} cy={yAt(shape.line, pick)} r="5" fill="hsl(225 87% 53%)" stroke="#fff" stroke-width="2" />
          </g>
        )}
      </svg>
      <div class="curve-reveal marks">
        {shape.marks.map((mark) => {
          const all = mark.keys.flatMap((k) => byKey.get(k) ?? []);
          if (!all.length) return null;
          const on = all.some((m) => open.includes(m.key));
          // The one being read stands alone; the moves next to it come back when it is closed.
          const shown = read && on ? [read] : all;
          const x = read && on ? shape.xOf(read.at) : mark.x;
          return (
            <button
              key={mark.keys.join()}
              class={`gone-hit ${on ? 'on' : ''}`}
              style={{ left: `${inBox(x, W) - MARK_HALF}px`, width: `${MARK_HALF * 2}px`, opacity: mark.opacity }}
              aria-expanded={on}
              aria-label={shown.map(moveName).join(', ')}
              onClick={() => onOpen(on ? [] : mark.keys)}
            >
              <span class="gone-tiles" style={{ top: `${Math.max(2, yAt(shape.line, x) - mark.lift - TILE_UP)}px` }}><MarkTiles moves={shown} /></span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
