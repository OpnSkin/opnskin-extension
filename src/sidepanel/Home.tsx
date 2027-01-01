import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { LocalValue, PopupState } from '../core/companion-handler';
import { setShownGame } from '../core/shown-game';
import type { OpnskinTransaction } from '../utils/types';
import { LoginCode } from './Login';
import { useSignIn } from './useSignIn';
import { L } from './i18n';
import { Curve, MORPH_MS, easeInOut } from './ValueCurve';
import { MoveDetail, MoveRow } from './Moves';
import { historyJobKey } from '../core/history-import';
import type { HistoryJob } from '../core/history-job';
import { withoutReversed, type ReversedTrade } from '../core/reversed-trades';
import { useUsdRate } from './usd';
import { withMarketSales, type InventoryMove, type MoveNote } from '../core/moves';
import { rememberedSales, type RememberedSale } from '../markets/market-memory';
import { site, openTab, Thumb, minutesAgo, useRuntimeEvent, GAMES, GameTabs, type GameKey, Spinner } from './shared';
import { formatPrice } from '../core/format';
import { getAutoDelistLog, type AutoDelistEntry } from '../core/auto-delist';
import { getSellInventory, referencePrice, OPNSKIN_BASE_URL, type SellItem } from '../api/opnskin-client';
import type { ValueNote } from '../core/value-recorder';
import { sendCompanion } from '../core/messages';
import { STORE_ORIGIN, LOGIN_ORIGIN } from '../steam/access-token';
import { cachedSeries, fetchSeries, pushSnapshot, saveMoveNote, type SeriesDays, type SeriesView } from '../core/value-sync';
import { useCached, TTL } from './cache';
import { syncInventory } from './Sell';
import { IconAlert, IconArrow, IconBolt, IconCoin, IconTrend, IconList, IconSend, IconTag, IconClock } from './icons';

export type HomeTarget = 'sell' | 'picks' | 'listings' | 'trades';
type Seg = 'activity' | 'inventory' | 'protected';
const SEGS: Seg[] = ['activity', 'inventory', 'protected'];

function daysUntil(iso: string | null): number | null {
  if (!iso) return null;
  return Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000));
}

/** "+1,2 %" / "−0,8 %": the sign always shown, one decimal. */
function signedPct(p: number): string {
  return `${p >= 0 ? '+' : '−'}${(Math.abs(p) * 100).toLocaleString(undefined, { maximumFractionDigits: 1 })} %`;
}

/** A number that glides to each new value (eased, like the curve), or null. */
function useTween(value: number | null, ms = MORPH_MS): number | null {
  const [shown, setShown] = useState(value);
  const current = useRef(value);
  useEffect(() => {
    const from = current.current;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (value === null || from === null || reduce || from === value) {
      current.current = value;
      setShown(value);
      return;
    }
    let raf = 0;
    const t0 = performance.now();
    const step = (now: number) => {
      const k = easeInOut(Math.min(1, (now - t0) / ms));
      current.current = from + (value - from) * k;
      setShown(current.current);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return shown;
}

type SteamStatus = 'ok' | 'refresh' | 'signedout' | 'store' | 'storeRefresh' | 'login';

/**
 * Whether the extension can reach Steam with the browser's session (its token):
 * without it, sales are not tracked and listings do not come down by
 * themselves. Signed out (no login cookie) and an expired session (~24 h
 * without a Steam visit) are told apart: they ask for different things.
 * Checked again whenever the panel comes back into view.
 */
function useSteamStatus(): [SteamStatus, () => void] {
  const [status, setStatus] = useState<SteamStatus>('ok');
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const check = async () => {
      const r: any = await chrome.runtime.sendMessage({ type: 'FETCH_ACCESS_TOKEN' }).catch(() => null);
      if (r?.success) return setStatus('ok');
      if (/STEAM_STORE_ACCESS_NEEDED/.test(String(r?.error))) return setStatus('store');
      if (/STEAM_STORE_SESSION_EXPIRED/.test(String(r?.error))) return setStatus('storeRefresh');
      if (/STEAM_LOGIN_ACCESS_NEEDED/.test(String(r?.error))) return setStatus('login');
      const c = await chrome.cookies.get({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure' }).catch(() => null);
      setStatus(c ? 'refresh' : 'signedout');
    };
    check();
    const again = () => {
      if (document.visibilityState === 'visible') check();
    };
    window.addEventListener('focus', again);
    document.addEventListener('visibilitychange', again);
    return () => {
      window.removeEventListener('focus', again);
      document.removeEventListener('visibilitychange', again);
    };
  }, [tick]);
  // Checked again on demand (an access just granted): at once, and once more
  // two seconds later, the time for the browser to apply it and Steam to answer.
  return [status, () => {
    setTick((t) => t + 1);
    setTimeout(() => setTick((t) => t + 1), 2000);
  }];
}

function Notices({ state, steam, recheck }: { state: PopupState; steam: SteamStatus; recheck: () => void }) {
  const out: string[] = [];
  const mismatch = !!(state.steam.steamId && state.user?.steamId && state.steam.steamId !== state.user.steamId);
  const r = state.trade;
  let hold: number | null = null;
  if (r && (!state.user?.steamId || r.sessionSteamId === state.user.steamId)) {
    if ((r.myEscrowDays ?? 0) > 0) hold = r.myEscrowDays ?? 0;
    else if (!r.canTrade && r.blocker === 'self') out.push(L.tradeBlocked(r.message ?? ''));
  }
  const steamOff = steam !== 'ok';
  if (!out.length && !mismatch && hold === null && !steamOff) return null;
  return (
    <div class="notices">
      {steamOff && !mismatch && (
        <div class="notice warn">
          <IconAlert size={16} />
          <span class="notice-body">
            {steam === 'login' ? L.loginAccessWhy : steam === 'store' ? L.storeAccessWhy : steam === 'storeRefresh' ? L.storeRefreshWhy : steam === 'signedout' ? L.steamSignedOutWhy : L.steamRefreshWhy}
            {steam === 'login' ? (
              <button class="mini" onClick={() => {
                // On the click itself: the browser grants a permission only on a gesture.
                // Reloaded after the grant, as CSFloat does: the service worker only gets the new access after a restart.
                chrome.permissions.request({ origins: [LOGIN_ORIGIN] }).then((ok) => { if (ok) setTimeout(() => chrome.runtime.reload(), 300); }).catch(() => {});
              }}>{L.loginAccessAllow}</button>
            ) : steam === 'store' ? (
              <button class="mini" onClick={() => {
                // On the click itself: the browser grants a permission only on a gesture.
                chrome.permissions.request({ origins: [STORE_ORIGIN] }).then((ok) => { if (ok) recheck(); }).catch(() => {});
              }}>{L.storeAccessAllow}</button>
            ) : steam === 'storeRefresh' ? (
              <button class="mini" onClick={() => openTab('https://store.steampowered.com/')}>{L.storeRefreshBtn}</button>
            ) : steam === 'signedout' ? (
              <button class="mini" onClick={() => openTab('https://steamcommunity.com/login/home/')}>{L.steamSignInBtn}</button>
            ) : (
              <button class="mini" onClick={() => openTab('https://steamcommunity.com/my/')}>{L.steamRefreshBtn}</button>
            )}
          </span>
        </div>
      )}
      {hold !== null && (
        <div class="notice warn">
          <IconAlert size={16} />
          <span class="notice-body">
            <b>{L.guardTitle}</b> {L.guardWhy(hold)}
            <button class="mini" onClick={() => openTab('https://store.steampowered.com/mobile')}>{L.guardBtn}</button>
          </span>
        </div>
      )}
      {mismatch && <SwitchAccount />}
      {out.map((text) => (
        <div class="notice warn"><IconAlert size={16} /><span>{text}</span></div>
      ))}
    </div>
  );
}

/** The browser is on another Steam account than OpnSkin: signs in to (or creates) that one's. */
function SwitchAccount() {
  const { step, signIn, sendCode, back } = useSignIn();
  const waiting = step === 'busy' || step === 'window';
  return (
    <div class="notice warn">
      <IconAlert size={16} />
      <span class="notice-body">
        <span>{step === 'twofa' ? L.codeSub : step === 'window' ? L.waitingLogin : step === 'banned' ? L.loginBanned : step === 'failed' ? L.loginFailed : L.accountMismatch}</span>
        {step === 'twofa' ? <LoginCode send={sendCode} onBack={back} /> : (
          <button class="mini" onClick={signIn} disabled={waiting}>{waiting ? <Spinner /> : L.switchAccount}</button>
        )}
      </span>
    </div>
  );
}

/** Rows of the list before "Show more". */
const MOVES_PAGE = 40;

function Activity({ state, moves, seen, onMove, onTrades }: {
  state: PopupState;
  /** Null when the server does not list them (not signed in): the last sales paid out stand in. */
  moves: InventoryMove[] | null;
  /** The move just read. */
  seen: string | null;
  onMove: (key: string) => void;
  onTrades: () => void;
}) {
  // Coming back from a move far down: the list is long enough to show it again.
  const [limit, setLimit] = useState(() => Math.max(MOVES_PAGE, (moves?.findIndex((m) => m.key === seen) ?? 0) + 20));
  const [log, setLog] = useState<AutoDelistEntry[]>([]);
  const reload = () => getAutoDelistLog().then(setLog);
  useEffect(() => {
    reload();
  }, []);
  useRuntimeEvent(['SP_LISTINGS_CHANGED'], reload);

  const timed = [
    ...log.slice(0, 8).map((e) => ({
      at: e.at,
      node: (
        <div class="ev">
          <span class="ev-i"><IconBolt size={16} /></span>
          <span class="ev-main">
            <span class="ev-t">{L.autoDelistedOne}</span>
            <span class="ev-s">{e.itemName} · {L.leftInTrade}</span>
          </span>
          <span class="ev-r"><span class="num">{formatPrice(e.price)}</span><small>{L.ago(minutesAgo(e.at) ?? 0)}</small></span>
        </div>
      ),
    })),
    ...(moves ?? []).map((m) => ({ at: m.at, node: <MoveRow key={m.key} move={m} seen={m.key === seen} onOpen={() => onMove(m.key)} /> })),
    ...(moves ? [] : state.recent).map((tx) => ({
      at: new Date(tx.createdAt).getTime(),
      node: (
        <div class="ev">
          <span class="ev-i blue"><IconCoin size={16} /></span>
          <span class="ev-main">
            <span class="ev-t">{L.paidOut}</span>
            <span class="ev-s">{tx.offer?.item?.name}</span>
          </span>
          <span class="ev-r"><span class="num">+{formatPrice(tx.offer?.price ?? 0)}</span><small>{L.ago(minutesAgo(tx.createdAt) ?? 0)}</small></span>
        </div>
      ),
    })),
  ].sort((a, b) => b.at - a.at);

  if (state.actions.length === 0 && timed.length === 0) return <div class="empty">{L.noActivity}</div>;
  return (
    <div class="feed">
      {state.actions.map((a) => {
        const tx = a.transaction;
        const fromSeller = a.action === 'send_trade' || a.action === 'accept_sale';
        const other = fromSeller ? tx.buyer?.name : tx.seller?.name;
        const title = a.action === 'accept_sale' ? L.acceptSale : a.action === 'send_trade' ? L.sendTrade : L.acceptTrade;
        return (
          <button class="ev" onClick={onTrades}>
            <span class="ev-i blue"><IconSend size={16} /></span>
            <span class="ev-main">
              <span class="ev-t">{title}</span>
              <span class="ev-s">{tx.offer?.item?.name}{other ? ` · ${other}` : ''}</span>
            </span>
            <span class="ev-r"><span class="num">{formatPrice(tx.offer?.price ?? 0)}</span><small>{L.now}</small></span>
          </button>
        );
      })}
      {timed.slice(0, limit).map((e) => e.node)}
      {timed.length > limit && <button class="btn ghost small" onClick={() => setLimit(limit + MOVES_PAGE)}>{L.mvMore}</button>}
    </div>
  );
}

function Inventory({ items, game, onSell }: { items: SellItem[] | null; game: string; onSell: (id: string) => void }) {
  if (items === null) return <div class="skeleton">{Array.from({ length: 4 }, () => <div class="sk-row" />)}</div>;
  if (items.length === 0) {
    return (
      <button class="empty" onClick={() => openTab('https://steamcommunity.com/my/inventory/')}>
        {L.openInventory} <IconArrow size={14} />
      </button>
    );
  }
  return (
    <>
      <p class="hint">{L.tapToSell}</p>
      <div class="feed">
        {items.slice(0, 40).map((item) => {
          const ref = referencePrice(item);
          return (
            <button class="ev" onClick={() => onSell(item.id)}>
              <Thumb src={item.icon} rarity={item.rarityCode} />
              <span class="ev-main">
                <span class="ev-t">{item.name}</span>
                <span class="ev-s">{typeof item.float === 'number' ? <span class="num">{item.float.toFixed(4)}</span> : game}</span>
              </span>
              <span class="ev-r"><span class="num">{ref ? formatPrice(ref) : '—'}</span></span>
            </button>
          );
        })}
      </div>
    </>
  );
}

function Protected({ escrow }: { escrow: OpnskinTransaction[] }) {
  if (escrow.length === 0) return <div class="empty"><IconClock size={16} />{L.noEscrow}</div>;
  return (
    <div class="feed">
      {escrow.map((tx) => {
        const days = daysUntil(tx.escrowUntil);
        // Seven days of Steam trade protection, drawn as cubes filling up.
        const done = days === null ? 0 : 7 - Math.min(7, days);
        return (
          <div class="ev">
            <Thumb src={tx.offer?.item?.image} />
            <span class="ev-main">
              <span class="ev-t">{tx.offer?.item?.name}</span>
              <span class="ev-s">
                {tx.isSeller ? L.sold : L.bought} · {days === null ? '' : days === 0 ? L.releaseToday : L.releaseIn(days)}
                <span class="steps">{Array.from({ length: 7 }, (_, i) => <i class={i < done ? 'on' : ''} />)}</span>
              </span>
            </span>
            <span class="ev-r"><span class="num">{formatPrice(tx.offer?.price ?? 0)}</span></span>
          </div>
        );
      })}
    </div>
  );
}

const PERIODS: SeriesDays[] = [7, 30, 90];

/** The background's import of a game's Steam history, followed from the panel; null when none is under way. */
function useHistoryJob(steamId: string | null | undefined, appId: number): HistoryJob | null {
  const [job, setJob] = useState<HistoryJob | null>(null);
  useEffect(() => {
    setJob(null);
    if (!steamId) return;
    const key = historyJobKey(steamId, appId);
    chrome.storage.local.get(key).then((v) => setJob((v[key] as HistoryJob | undefined) ?? null));
    const onChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && changes[key]) setJob((changes[key].newValue as HistoryJob | undefined) ?? null);
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, [steamId, appId]);
  return job;
}

/** What the extension noted of one game itself: CS2 comes with the panel's state, the others are asked. */
function useLocalValue(state: PopupState, appId: number): LocalValue {
  const [other, setOther] = useState<{ appId: number; value: LocalValue } | null>(null);
  const load = () => {
    if (appId === 730) return;
    sendCompanion<LocalValue>({ type: 'CP_GET_VALUE', appId }).then((value) => value && setOther({ appId, value })).catch(() => {});
  };
  useEffect(load, [appId, state.steam.steamId]);
  useRuntimeEvent(['SP_VALUE_CHANGED'], load);
  if (appId === 730) return state;
  return other?.appId === appId ? other.value : { inventory: null, history: [], marketChange: null };
}

/** How often an open panel asks for the curve again. */
const SERIES_REFRESH_MS = 5 * 60_000;

/**
 * The server-kept curve (core/value-sync.ts): drawn from the local cache at
 * once, then refreshed. On opening, the inventory is sent (a fresh anchor),
 * Steam's history is read and uploaded when the server lacks some, and the
 * points are fetched again once the server has recomputed them.
 */
function useServerSeries(state: PopupState, days: SeriesDays, appId: number): { view: SeriesView | null; job: HistoryJob | null; drawnDays: SeriesDays; setMoveNote: (key: string, note: MoveNote) => Promise<boolean> } {
  const steamId = state.steam.steamId;
  const usable = state.authed && !!steamId && state.user?.steamId === steamId && state.settings.priceSource === 'cash';
  // The points with the period they cover: a period just clicked is not drawn with the previous one's points.
  const [{ view, drawnDays }, setDrawn] = useState<{ view: SeriesView | null; drawnDays: SeriesDays }>({ view: null, drawnDays: days });
  const show = (v: SeriesView | null, of: SeriesDays) => setDrawn({ view: v, drawnDays: of });
  const job = useHistoryJob(usable ? steamId : null, appId);
  const started = useRef(new Set<number>());

  // The period and game on screen now: an answer for another one is dropped.
  const shown = useRef({ days, appId });
  shown.current = { days, appId };
  const onScreen = () => shown.current.appId === appId;
  const refetch = async (): Promise<SeriesView | null> => {
    const asked = shown.current.days;
    const r = await fetchSeries(asked, appId);
    if (!r || r.steamId !== steamId) return null;
    if (onScreen() && asked === shown.current.days) show(r.series, asked);
    return r.series;
  };
  // The other periods, ahead of a click: they are drawn from the stored copy at once.
  const ahead = async () => {
    for (const d of PERIODS) if (d !== shown.current.days && onScreen()) await fetchSeries(d, appId);
  };
  // The server recomputes in the background after new data: fetch again shortly.
  const settling = useRef(0);
  const settle = async () => {
    const mine = ++settling.current;
    for (const wait of [4_000, 12_000, 30_000]) {
      await new Promise((r) => setTimeout(r, wait));
      if (mine !== settling.current) return; // newer data: its own turn has started
      await refetch();
      await ahead();
    }
  };

  // Cached, then fresh, for the period and game shown.
  const drawn = useRef(appId);
  useEffect(() => {
    if (!usable || !steamId) {
      show(null, days);
      return;
    }
    let live = true;
    if (drawn.current !== appId) {
      // Another game: its own curve or none, never the previous one's.
      drawn.current = appId;
      show(null, days);
    }
    cachedSeries(steamId, days, appId).then((v) => live && v && show(v, days));
    fetchSeries(days, appId).then((r) => live && r && r.steamId === steamId && show(r.series, days));
    return () => {
      live = false;
    };
  }, [usable, steamId, days, appId]);

  // Once per panel opening and game: fresh inventory, then history if due.
  useEffect(() => {
    if (!usable || !steamId || started.current.has(appId)) return;
    started.current.add(appId);
    (async () => {
      const changed = await pushSnapshot(true, appId).catch(() => false);
      const first = await refetch();
      if (!first && appId !== 730) return; // nothing of this game: no history to read
      await chrome.runtime.sendMessage({ type: 'SP_READ_HISTORY', appId }).catch(() => {});
      if (changed) await settle();
      else await ahead();
    })();
  }, [usable, steamId, appId]);

  // Each part of the history uploaded, and the last one (the job is gone), changes the curve.
  const sent = useRef({ appId, n: 0 });
  useEffect(() => {
    const last = sent.current;
    const n = job?.sent ?? 0;
    const changed = last.appId === appId && (n > last.n || (!job && last.n > 0));
    sent.current = { appId, n };
    if (changed) settle().catch(() => {});
  }, [appId, job?.sent, !job]);

  // The panel can stay open for hours: the curve keeps up without leaving the screen.
  useEffect(() => {
    if (!usable || !steamId) return;
    let last = Date.now();
    const tick = async () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < SERIES_REFRESH_MS) return;
      last = Date.now();
      const changed = await pushSnapshot(false, appId).catch(() => false);
      await refetch();
      if (changed) await settle();
    };
    const timer = setInterval(tick, 60_000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [usable, steamId, appId]);

  // Shown at once; put back when the server did not take it.
  const setMoveNote = async (key: string, next: MoveNote): Promise<boolean> => {
    if (!steamId || !view) return false;
    const before = view.moves?.find((m) => m.key === key)?.note ?? null;
    const put = (n: MoveNote | null) => setDrawn((d) => (d.view ? { ...d, view: { ...d.view, moves: d.view.moves?.map((m) => (m.key === key ? { ...m, note: n } : m)) } } : d));
    put(next);
    try {
      await saveMoveNote(steamId, appId, key, next);
    } catch {
      put(before);
      return false;
    }
    refetch().catch(() => {});
    return true;
  };

  return { view, job, drawnDays, setMoveNote };
}

/** The game on screen, kept between two visits to the wallet, and between two openings (shown-game.ts). */
let lastGame: GameKey = 'cs2';
export const setFirstGame = (appId: number) => {
  lastGame = GAMES.find((g) => Number(g.appid) === appId)?.key ?? 'cs2';
};

/** The curve is drawn from one point per this long, by period. */
const BUCKET_MS: Record<SeriesDays, number> = { 7: 3 * 3_600_000, 30: 86_400_000, 90: 2 * 86_400_000 };
const NO_MOVES: InventoryMove[] = [];

export function Home({ state, go }: { state: PopupState; go: (target: HomeTarget, game: GameKey, preselect?: string) => void }) {
  const [game, setGame] = useState<GameKey>(lastGame);
  const { appid, label } = GAMES.find((g) => g.key === game)!;
  const appId = Number(appid);
  const pick = (g: GameKey) => {
    lastGame = g;
    setGame(g);
    setOpen([]);
    setSeen(null);
    setShownGame('panel', Number(GAMES.find((x) => x.key === g)!.appid));
  };
  const [seg, setSeg] = useState<Seg>('activity');
  const { data: inv, reload: reloadInv } = useCached(`inventory:${appid}`, TTL.inventory, () => getSellInventory(appid), appid === '730');
  // The Inventory segment lists the inventory synced on OpnSkin: never synced, sync once.
  const synced = useRef(new Set<string>());
  useEffect(() => {
    if (!inv || inv.items.length > 0 || !inv.needsSync || synced.current.has(appid)) return;
    synced.current.add(appid);
    syncInventory(appid, false).then(() => reloadInv(true));
  }, [inv]);
  const items = useMemo<SellItem[] | null>(
    () => (inv ? [...inv.items].sort((a, b) => (referencePrice(b) ?? 0) - (referencePrice(a) ?? 0)) : null),
    [inv],
  );

  // Opening the panel asks for a fresh reading of the whole Steam inventory
  // (skipped when the last one is under 5 minutes old); the state reloads when it lands.
  const [empty, setEmpty] = useState(false);
  useEffect(() => {
    let live = true;
    setEmpty(false);
    sendCompanion<{ empty?: boolean }>({ type: 'CP_REFRESH_INVENTORY_VALUE', appId }).then((r) => live && setEmpty(!!r?.empty)).catch(() => {});
    return () => {
      live = false;
    };
  }, [appId]);

  // The value and its curve. Signed in to OpnSkin with the browser's Steam
  // account (and pricing at OpnSkin's cash prices, the ones the server keeps
  // a history of): the server's hourly curve, built from Steam's inventory
  // history and kept while the browser is closed. Otherwise what the
  // extension noted locally.
  const [days, setDays] = useState<SeriesDays>(30);
  const [steam, recheckSteam] = useSteamStatus();
  const server = useServerSeries(state, days, appId);
  const local = useLocalValue(state, appId);
  const snapshot = local.inventory;
  // Trades Steam undid are neither sales nor purchases: told as such, and the value as if the items had stayed.
  const [reversed, setReversed] = useState<ReversedTrade[]>([]);
  useEffect(() => {
    chrome.runtime.sendMessage({ type: 'SP_REVERSED_TRADES' }).then((a) => Array.isArray(a?.trades) && setReversed(a.trades)).catch(() => {});
  }, [server.view]);
  const drawn = useMemo<{ notes: ValueNote[]; moves: InventoryMove[] | null } | null>(() => {
    if (!server.view || server.view.points.length < 2) return null;
    const points = server.view.points.map(([t, v]) => ({ t, v }));
    if (!server.view.moves) return { notes: points, moves: null };
    return withoutReversed(server.view.moves, points, reversed.filter((t) => t.appId === appId));
  }, [server.view, reversed, appId]);
  const serverNotes = drawn?.notes ?? null;
  // Every move of the period, with the site for the sales this browser saw elsewhere.
  const usd = useUsdRate();
  const [sales, setSales] = useState<RememberedSale[]>([]);
  useEffect(() => {
    rememberedSales().then(setSales).catch(() => {});
  }, [server.view]);
  const moves = useMemo(() => (drawn?.moves ? withMarketSales(drawn.moves, sales, usd) : null), [drawn, sales, usd]);
  // The moves explained in the sheet (their keys), where they were opened from, and the last one read.
  const [open, setOpen] = useState<string[]>([]);
  const [group, setGroup] = useState<string[]>([]);
  const [seen, setSeen] = useState<string | null>(null);
  const opened = open.flatMap((k) => moves?.find((m) => m.key === k) ?? []);
  const openMoves = (keys: string[]) => {
    if (open.length === 1) setSeen(open[0]);
    setGroup([]);
    setOpen(keys);
  };
  const closeMove = () => {
    setSeen(open[0] ?? null);
    setOpen(group);
    setGroup([]);
  };
  const total = serverNotes ? serverNotes[serverNotes.length - 1].v : snapshot?.total ?? null;
  const notes = useMemo(
    () => serverNotes ?? local.history.filter((n) => n.t >= Date.now() - days * 86_400_000),
    [serverNotes, local.history, days],
  );
  // The change under the value follows the period: the market's move on the
  // items held now (buys and sales left out), computed by the server on every
  // item. Locally: the 30-day move on the top items, or for 7 and 90 days the
  // curve's own start against its end.
  const change = useMemo<{ pct: number; delta: number } | null>(() => {
    if (serverNotes) return server.view?.marketChange ?? null;
    if (!total) return null;
    if (days === 30 && local.marketChange) {
      const p = local.marketChange.pct;
      return { pct: p, delta: total - total / (1 + p) };
    }
    const first = notes[0]?.v;
    return first && notes.length >= 2 ? { pct: total / first - 1, delta: total - first } : null;
  }, [serverNotes, server.view, total, days, local.marketChange, notes]);
  // The figures run to their new value when the period changes.
  const pct = useTween(change ? change.pct : null);
  const delta = useTween(change ? change.delta : null);

  return (
    <>
      <Notices state={state} steam={steam} recheck={recheckSteam} />
      <GameTabs game={game} onPick={pick} />
      <section class="bal">
        <div class="k">{L.inventoryValue}</div>
        <div class="v num">{total ? formatPrice(total) : '—'}</div>
        {delta !== null && pct !== null ? (
          <div class="d">
            <span class="chg num">
              {delta >= 0 ? '+' : '−'}{formatPrice(Math.abs(delta))}<span class="chg-gap" />{signedPct(pct)}
            </span>
            <span>{L.overDays(days)}</span>
          </div>
        ) : !total && empty ? (
          <div class="d">{L.noGameItems(label)}</div>
        ) : !total && !state.steam.steamId && steam === 'ok' ? (
          <button class="empty-cta" onClick={() => openTab('https://steamcommunity.com/login/')}>
            {L.signInSteam} <IconArrow size={14} />
          </button>
        ) : null}
      </section>
      <Curve
        notes={notes}
        bucketMs={BUCKET_MS[serverNotes ? server.drawnDays : days]}
        moves={moves ?? NO_MOVES}
        open={open}
        onOpen={openMoves}
      />
      <div class="periods" role="tablist">
        <span class="ind" style={{ transform: `translateX(${PERIODS.indexOf(days) * 100}%)` }} />
        {PERIODS.map((d) => (
          <button role="tab" aria-selected={days === d} class={days === d ? 'on' : ''} onClick={() => { setDays(d); setOpen([]); setSeen(null); }}>{L.period(d)}</button>
        ))}
      </div>
      {server.job && <div class="chart-note">{server.job.signedOut ? L.historySignedOut : L.historyReading(Math.round(server.job.share * 100))}</div>}

      <nav class="acts">
        <button class="act primary" onClick={() => go('sell', game)}>
          <span class="ring"><IconTag size={20} /></span>
          {L.tabSell}
        </button>
        <button class="act" onClick={() => go('picks', game)}>
          <span class="ring"><IconTrend size={20} /></span>
          {L.tabPicks}
        </button>
        <button class="act" onClick={() => go('listings', game)}>
          <span class="ring"><IconList size={20} /></span>
          {L.tabListings}
        </button>
        <button class="act" onClick={() => go('trades', game)}>
          <span class="ring">
            <IconSend size={20} />
            {state.actions.length > 0 && <i class="badge">{state.actions.length}</i>}
          </span>
          {L.actTrades}
        </button>
      </nav>

      <section class="sheet">
        <div class="grab" />
        {opened.length === 1 ? (
          <MoveDetail key={opened[0].key} move={opened[0]} onNote={(note) => server.setMoveNote(opened[0].key, note)} onClose={closeMove} />
        ) : opened.length > 1 ? (
          <>
            <header class="gone-h">
              <span><b>{L.mvNear(opened.length)}</b></span>
              <button class="mini" onClick={() => setOpen([])}>{L.goneClose}</button>
            </header>
            <div class="scroll">
              <div class="feed">
                {opened.map((m) => <MoveRow key={m.key} move={m} seen={m.key === seen} onOpen={() => { setGroup(open); setOpen([m.key]); }} />)}
              </div>
            </div>
          </>
        ) : (
          <>
            <div class="seg" role="tablist">
              <span class="ind" style={{ transform: `translateX(${SEGS.indexOf(seg) * 100}%)` }} />
              {SEGS.map((s) => (
                <button role="tab" aria-selected={seg === s} class={seg === s ? 'on' : ''} onClick={() => setSeg(s)}>
                  {s === 'activity' ? L.segActivity : s === 'inventory' ? L.segInventory : L.segProtected}
                  {s === 'protected' && state.escrow.length > 0 ? ` ${state.escrow.length}` : ''}
                </button>
              ))}
            </div>
            <div class="scroll">
              {seg === 'activity' && <Activity state={state} moves={moves} seen={seen} onMove={(k) => openMoves([k])} onTrades={() => go('trades', game)} />}
              {seg === 'inventory' && <Inventory items={items} game={label} onSell={(id) => go('sell', game, id)} />}
              {seg === 'protected' && <Protected escrow={state.escrow} />}
            </div>
          </>
        )}
      </section>
    </>
  );
}
