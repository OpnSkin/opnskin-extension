import { errorMessage } from '../utils/errors';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { L } from './i18n';
import { GAMES, GameTabs, Thumb, Spinner, SubHeader, minutesAgo, openTab, type GameKey } from './shared';
import { STORE_ORIGIN, LOGIN_ORIGIN } from '../steam/access-token';
import { SellFlow, type Chip } from './Lister';
import { getSellInventory, getMyListings, getBestBid, referencePrice, priceError, type SellItem, type SellInventory, type NewListing } from '../api/opnskin-client';
import { formatPrice } from '../core/format';
import { IconSearch, IconSync, IconCheck, IconExternal } from './icons';
import { MARKET_CLIENT, MARKET_LABEL, type Market } from '../markets/keys';
import { cached, peek, invalidate, TTL } from './cache';

/** Ask the background for a fresh inventory sync, the same request the sell page makes. */
/** Asks the background to read the Steam inventory and send it to OpnSkin; the error says why when it could not. */
export function syncInventory(appid: string, force: boolean): Promise<{ ok: boolean; error?: string }> {
  return chrome.runtime
    .sendMessage({ type: 'SELL_SYNC_INVENTORY', force, appid })
    .then((r: any) => ({ ok: !!r?.success, error: r?.success ? undefined : String(r?.error ?? 'no answer from the extension') }))
    .catch((e) => ({ ok: false, error: errorMessage(e) }));
}

const ADJUST = [
  { label: '−5 %', f: 0.95 },
  { label: '−2 %', f: 0.98 },
  { label: L.market, f: 1 },
  { label: '+3 %', f: 1.03 },
];

export function Sell({
  onBack,
  onConnect,
  onListed,
  preselect,
  initialGame = 'cs2',
}: {
  onBack: () => void;
  /** Opens the settings, where the other sites are connected. */
  onConnect: () => void;
  onListed: () => void;
  /** One item id (from the wallet's inventory), or ids with a price (from Opportunities). */
  preselect?: string | Record<string, string> | null;
  /** The game shown first: the one the wallet was on. */
  initialGame?: GameKey;
}) {
  const [game, setGame] = useState<GameKey>(initialGame);
  const appid = GAMES.find((g) => g.key === game)!.appid;
  const [inv, setInv] = useState<SellInventory | null>(() => peek<SellInventory>(`inventory:${appid}`) ?? null);
  const [listed, setListed] = useState<Set<string>>(new Set());
  // The list waits for the seller's listings: shown before them, items already on sale flashed by.
  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [query, setQuery] = useState('');
  const [prices, setPrices] = useState<Map<string, string>>(new Map());
  const [factor, setFactor] = useState(1);
  const [live, setLive] = useState(false);
  const [toast, setToast] = useState<{ text: string; client?: Market } | null>(null);
  const client = toast?.client && MARKET_CLIENT[toast.client];
  // Why the last sync failed, shown instead of an empty list.
  const [syncError, setSyncError] = useState<string | null>(null);
  // Signed out of Steam (no login cookie) rather than an expired session.
  const [signedOut, setSignedOut] = useState(false);
  useEffect(() => {
    if (!syncError) return;
    chrome.cookies.get({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure' }).then((c) => setSignedOut(!c)).catch(() => {});
  }, [syncError]);

  const load = async (sync = false) => {
    setLoading(true);
    try {
      if (sync) {
        setSyncing(true);
        const r = await syncInventory(appid, true);
        setSyncError(r.ok ? null : r.error ?? L.error);
        setSyncing(false);
        invalidate(`inventory:${appid}`, 'picks');
      }
      const [data, mine] = await Promise.all([
        cached(`inventory:${appid}`, TTL.inventory, () => getSellInventory(appid), { persist: appid === '730' }),
        cached('listings', TTL.listings, getMyListings).catch(() => []),
      ]);
      setListed(new Set(mine.map((m) => m.itemId)));
      setInv(data);
      setReady(true);
      // First visit: nothing synced yet, do it once without being asked.
      if (!sync && data.needsSync && data.items.length === 0) return load(true);
      // Opened from the wallet's inventory list: that item comes selected.
      if (preselect && !sync) {
        const ids = new Set(data.items.map((i) => i.id));
        if (typeof preselect === 'string') {
          const item = data.items.find((i) => i.id === preselect);
          if (item) setPrices(new Map([[item.id, (referencePrice(item) ?? 0.5).toFixed(2)]]));
        } else {
          setPrices(new Map(Object.entries(preselect).filter(([id]) => ids.has(id))));
        }
      }
    } catch (e) {
      setSyncError(errorMessage(e) === 'NOT_AUTHENTICATED' ? L.syncSignedOut : errorMessage(e, L.error));
      setInv({ success: false, items: [], syncedAt: null, needsSync: true });
      setReady(true);
    } finally {
      setLoading(false);
      setSyncing(false);
    }
  };

  // Back in the panel after signing in to Steam in a tab: try again on its own.
  useEffect(() => {
    if (!syncError || !/SESSION_EXPIRED|WebAPI token/.test(syncError)) return;
    const again = () => { if (document.visibilityState === 'visible') load(true); };
    window.addEventListener('focus', again);
    document.addEventListener('visibilitychange', again);
    return () => {
      window.removeEventListener('focus', again);
      document.removeEventListener('visibilitychange', again);
    };
  }, [syncError]);

  useEffect(() => {
    setPrices(new Map());
    setInv(peek<SellInventory>(`inventory:${appid}`) ?? null);
    load();
  }, [appid]);

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    // What can be sold: items already on sale are in Listings, not here.
    const all = (inv?.items ?? []).filter((i) => !listed.has(i.id) && (!q || i.name.toLowerCase().includes(q)));
    // Most valuable first: what a seller came to list.
    return all.sort((a, b) => (referencePrice(b) ?? 0) - (referencePrice(a) ?? 0));
  }, [inv, query, listed]);

  const byId = useMemo(() => new Map((inv?.items ?? []).map((i) => [i.id, i])), [inv]);

  // Functional updates: two quick clicks must not both start from the same map.
  const toggle = (item: SellItem) => {
    if (listed.has(item.id)) return;
    setPrices((prev) => {
      const next = new Map(prev);
      if (next.has(item.id)) next.delete(item.id);
      else next.set(item.id, Math.max(0.01, (referencePrice(item) ?? 0.5) * factor).toFixed(2));
      return next;
    });
  };

  // Every item shown (search applied) not already listed and with a market
  // price, at the current shortcut. The recap sheet is the confirmation.
  const selectAll = () => {
    setPrices((prev) => {
      const next = new Map(prev);
      for (const item of items) {
        const ref = referencePrice(item);
        if (!listed.has(item.id) && ref && !next.has(item.id)) next.set(item.id, Math.max(0.01, ref * factor).toFixed(2));
      }
      return next;
    });
  };

  const adjustAll = (f: number) => {
    setFactor(f);
    setPrices((prev) => {
      const next = new Map(prev);
      for (const id of next.keys()) {
        const ref = referencePrice(byId.get(id)!);
        if (ref) next.set(id, Math.max(0.01, ref * f).toFixed(2));
      }
      return next;
    });
  };

  const selection: NewListing[] = [];
  let invalid = false;
  for (const [id, raw] of prices) {
    const item = byId.get(id);
    if (!item) continue;
    const price = Number(raw.replace(',', '.'));
    if (priceError(price, referencePrice(item))) invalid = true;
    selection.push({
      itemId: item.id,
      itemName: item.name,
      itemImage: item.icon,
      rarityCode: item.rarityCode ?? null,
      game,
      price: Number.isFinite(price) ? Math.round(price * 100) / 100 : 0,
      followPriceTrend: live,
      allowBargain: true,
    });
  }
  const chips: Chip[] = ADJUST.map((a) => ({ label: a.label, on: factor === a.f, onClick: () => adjustAll(a.f) }));

  const synced = minutesAgo(inv?.syncedAt);

  return (
    <>
      <SubHeader title={L.tabSell} onBack={onBack}>
        <button class="icon-btn" title={L.sync} onClick={() => load(true)} disabled={syncing}>
          {syncing ? <Spinner /> : <IconSync size={16} />}
        </button>
      </SubHeader>
      <div class="scroll">
        <div class="view">
          <GameTabs game={game} onPick={setGame} />
          <div class="toolbar">
            <label class="search">
              <IconSearch size={15} />
              <input value={query} placeholder={L.search} onInput={(e) => setQuery((e.target as HTMLInputElement).value)} />
            </label>
          </div>
          <div class="selbar">
            <span class="meta-line">
              {syncing ? L.syncing : listed.size > 0 ? L.listed(listed.size) : ''}
            </span>
            {items.some((i) => !listed.has(i.id) && referencePrice(i)) && (
              <button onClick={selectAll}>{L.selectAllItems}</button>
            )}
          </div>

          {toast && <div class="notice ok"><IconCheck size={16} /><span class="notice-body"><span>{toast.text}</span>{client && toast.client && <button class="mk-keylink" onClick={() => openTab(client)}>{L.mkGetClient(MARKET_LABEL[toast.client])} <IconExternal size={13} /></button>}</span></div>}

          {!ready || (loading && !inv) || (syncing && (inv?.items.length ?? 0) === 0) ? (
            <div class="skeleton">{Array.from({ length: 6 }, () => <div class="sk-row" />)}</div>
          ) : items.length === 0 && syncError && !query ? (
            <div class="empty sync-err">
              <b>{L.syncFailed}</b>
              {/STEAM_LOGIN_ACCESS_NEEDED/.test(syncError) ? (
                <>
                  <span>{L.loginAccessWhy}</span>
                  <button class="btn small primary" onClick={() => {
                    chrome.permissions.request({ origins: [LOGIN_ORIGIN] }).then((ok) => { if (ok) setTimeout(() => chrome.runtime.reload(), 300); }).catch(() => {});
                  }}>{L.loginAccessAllow}</button>
                </>
              ) : /STEAM_STORE_ACCESS_NEEDED/.test(syncError) ? (
                <>
                  <span>{L.storeAccessWhy}</span>
                  <button class="btn small primary" onClick={() => {
                    // Asked on the click itself: the browser grants it only on a gesture.
                    chrome.permissions.request({ origins: [STORE_ORIGIN] }).then((ok) => { if (ok) load(true); }).catch(() => {});
                  }}>{L.storeAccessAllow}</button>
                </>
              ) : /STEAM_STORE_SESSION_EXPIRED/.test(syncError) ? (
                <>
                  <span>{L.storeRefreshWhy}</span>
                  <span class="row-btns">
                    <button class="btn small primary" onClick={() => openTab('https://store.steampowered.com/')}>{L.storeRefreshBtn}</button>
                    <button class="btn small" onClick={() => load(true)}>{L.retry}</button>
                  </span>
                </>
              ) : /STEAM_SESSION_EXPIRED|WebAPI token/.test(syncError) ? (
                <>
                  <span>{signedOut ? L.steamSignedOutWhy : L.steamRefreshWhy}</span>
                  <span class="row-btns">
                    <button class="btn small primary" onClick={() => openTab(signedOut ? 'https://steamcommunity.com/login/home/' : 'https://steamcommunity.com/my/')}>
                      {signedOut ? L.steamSignInBtn : L.steamRefreshBtn}
                    </button>
                    <button class="btn small" onClick={() => load(true)}>{L.retry}</button>
                  </span>
                </>
              ) : (
                <>
                  <span class="err">{syncError}</span>
                  <button class="btn small" onClick={() => load(true)}>{L.retry}</button>
                </>
              )}
            </div>
          ) : items.length === 0 ? (
            <div class="empty">{L.noItems}</div>
          ) : (
            <div class="grid">
              {items.map((item) => {
                const ref = referencePrice(item);
                const isListed = listed.has(item.id);
                const raw = prices.get(item.id);
                const on = raw !== undefined;
                const err = on ? priceError(Number(raw!.replace(',', '.')), ref) : null;
                return (
                  <div class={`card ${on ? 'on' : ''} ${isListed ? 'listed' : ''}`}>
                    <button class="card-hit" onClick={() => toggle(item)} disabled={isListed} aria-pressed={on}>
                      <Thumb src={item.icon} rarity={item.rarityCode} />
                      <span class="card-n" title={item.name}>{item.name}</span>
                      <span class="card-s">
                        {ref ? <span class="num">{formatPrice(ref)}</span> : <span>—</span>}
                        {typeof item.float === 'number' && <span class="float num">{item.float.toFixed(4)}</span>}
                      </span>
                      {typeof item.float === 'number' && (
                        <span class="wear"><i style={{ left: `${Math.min(1, item.float) * 100}%` }} /></span>
                      )}
                      <span class="tick">{isListed ? L.alreadyListed : <IconCheck size={12} />}</span>
                    </button>
                    {on && (
                      <label class={`price-in ${err ? 'bad' : ''}`}>
                        <input
                          inputMode="decimal"
                          value={raw}
                          onInput={(e) => {
                            const v = (e.target as HTMLInputElement).value;
                            setPrices((prev) => new Map(prev).set(item.id, v));
                          }}
                        />
                        <span>€</span>
                      </label>
                    )}
                    {err && <span class="err small">{err === 'min' ? L.priceMin : L.priceMax}</span>}
                    {on && game === 'cs2' && (
                      <BidHint
                        item={item}
                        price={Number(raw!.replace(',', '.'))}
                        onUseBid={(bid) => setPrices((prev) => new Map(prev).set(item.id, bid.toFixed(2)))}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <SellFlow
        items={selection}
        invalid={invalid}
        chips={chips}
        live={{ value: live, set: setLive }}
        onReprice={(next) => setPrices((prev) => new Map([...prev, ...Object.entries(next).map(([id, eur]) => [id, eur.toFixed(2)] as const)]))}
        onConnect={onConnect}
        onListed={(created, ids, note) => {
          setPrices(new Map());
          setListed(new Set([...listed, ...ids]));
          setToast(note ? { text: `${L.done(created)} · ${note.text}`, client: note.client } : { text: L.done(created) });
          setTimeout(() => setToast(null), note?.client ? 20_000 : note?.failed ? 9000 : 4000);
          onListed();
        }}
      />
    </>
  );
}

/**
 * The best buy order under the price field, as on the site's sell form. A
 * listing under a standing order is filled at once at the LISTING's price, so
 * a seller typing €9.50 while someone bids €12 loses €2.50 without knowing.
 * Under the bid the line offers to set the price to it: listed at the bid, the
 * order takes it right away at that price. One lookup per selected item.
 */
function BidHint({ item, price, onUseBid }: { item: SellItem; price: number; onUseBid: (bid: number) => void }) {
  const [bid, setBid] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    getBestBid('cs2', item.name, typeof item.float === 'number' ? item.float : null)
      .then((b) => live && setBid(b?.price ?? null))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [item.id]);
  if (bid === null) return null;
  const below = Number.isFinite(price) && price > 0 && price < bid;
  return (
    <div class={`bid ${below ? 'under' : ''}`}>
      <span class="bid-t">{below ? L.bidMore(formatPrice(bid - price)) : L.bidLabel}</span>
      {below ? (
        <button class="bid-use" onClick={() => onUseBid(bid)}>{L.bidUse(formatPrice(bid))}</button>
      ) : (
        <span class="num">{formatPrice(bid)}</span>
      )}
    </div>
  );
}
