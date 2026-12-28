import { errorMessage } from '../utils/errors';
import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { L } from './i18n';
import { Thumb, Spinner, Toggle, SubHeader, useRuntimeEvent, minutesAgo, MarketMark } from './shared';
import { getMyListings, delistOffer, createListings, updateOfferPrice, priceError, ApiError, type MyListing, type NewListing } from '../api/opnskin-client';
import { SetupStep, type SetupCode } from './Lister';
import { type ElsewhereItem, crossList, delistElsewhere, floorCents, getCrossPrefs, getCrossRecords, marketsOf, priceFor, removeElsewhere, removeFrom, repriceElsewhere, repriceOn, type CrossRecord } from '../markets/crosslist';
import { connectedMarkets, MARKET_LABEL, MARKETS, takesGame, type Market } from '../markets/keys';
import { displayIsUsd, displaySymbol, displayToUsdCents, usd, usdCentsToDisplayInput, usdInDisplay, useUsdRate } from './usd';
import { sendCompanion, SUPPORTED_APPS, type PriceMap } from '../core/messages';
import { getAutoDelistLog, markRelisted, AUTO_DELIST_LOG_KEY, type AutoDelistEntry } from '../core/auto-delist';
import type { CompanionSettings } from '../core/settings';
import { formatPrice, getDisplayRate } from '../core/format';
import { IconBolt, IconSync, IconSearch } from './icons';
import { cached, peek, invalidate, TTL } from './cache';

const GAME_KEYS = ['cs2', 'dota2', 'rust', 'tf2'];
/** A listing this far above the market price is flagged, with a one-click fix. */
const ABOVE = 1.1;

/** Market price per listing id: cash price, Steam as fallback, from the companion's price cache. */
async function marketPrices(listings: MyListing[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const byApp = new Map<number, MyListing[]>();
  for (const l of listings) {
    const app = Object.entries(SUPPORTED_APPS).find(([, a]) => a.game === l.game)?.[0];
    if (!app) continue;
    byApp.set(Number(app), [...(byApp.get(Number(app)) ?? []), l]);
  }
  await Promise.all(
    [...byApp].map(async ([appId, ls]) => {
      const prices = await sendCompanion<PriceMap>({ type: 'CP_GET_PRICES', appId, names: ls.map((l) => l.itemName) }).catch(() => ({}) as PriceMap);
      for (const l of ls) {
        const e = prices[l.itemName];
        const ref = e?.c ?? e?.s ?? null;
        if (ref && ref > 0) out.set(l.id, ref);
      }
    }),
  );
  return out;
}

type Filter = 'all' | 'above' | 'solo' | Market;

/** "AK-47 | Redline (Field-Tested)" as the skin and its wear, for a two-line row. */
function splitName(name: string): { title: string; wear: string | null } {
  const m = /^(.*?)\s*\(([^()]+)\)\s*$/.exec(name);
  return m ? { title: m[1], wear: m[2] } : { title: name, wear: null };
}

export function Listings({
  settings,
  onSettings,
  onBack,
  monthSales,
}: {
  settings: CompanionSettings;
  onSettings: (p: Partial<CompanionSettings>) => void;
  onBack: () => void;
  monthSales: { count: number; total: number };
}) {
  const [listings, setListings] = useState<MyListing[] | null>(() => peek<MyListing[]>('listings') ?? null);
  const [log, setLog] = useState<AutoDelistEntry[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [market, setMarket] = useState<Map<string, number>>(new Map());

  // force after a write; otherwise the cached list (TTL.listings) is enough.
  const load = useCallback(async (force = false) => {
    if (force) invalidate('picks', 'state');
    const [mine, entries] = await Promise.all([
      cached('listings', TTL.listings, getMyListings, { force }).catch(() => [] as MyListing[]),
      getAutoDelistLog(),
    ]);
    setListings(mine);
    setLog(entries);
    marketPrices(mine.filter((l) => l.status === 'AVAILABLE')).then(setMarket).catch(() => {});
  }, []);

  const toMarket = async (l: MyListing, ref: number) => {
    setBusy(l.id);
    try {
      await updateOfferPrice(l.id, ref);
      await load(true);
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => {
    load();
    const onStorage = (changes: Record<string, unknown>, area: string) => {
      if (area === 'local' && changes[AUTO_DELIST_LOG_KEY]) load(true);
    };
    chrome.storage.onChanged.addListener(onStorage);
    return () => chrome.storage.onChanged.removeListener(onStorage);
  }, []);
  useRuntimeEvent(['SP_LISTINGS_CHANGED'], () => load(true));

  // Where each item is also listed (cross-listing), by Steam asset id.
  const [cross, setCross] = useState<Record<string, CrossRecord>>({});
  // On the other sites but not on OpnSkin (the extension's own and hand-made listings).
  const [elsewhere, setElsewhere] = useState<ElsewhereItem[]>([]);
  // Two views of the list: what is on OpnSkin, and what is on sale only elsewhere.
  const [tab, setTab] = useState<'opnskin' | 'elsewhere'>('opnskin');
  const loadElsewhere = () =>
    chrome.runtime.sendMessage({ type: 'SP_ELSEWHERE_ONLY' }).then((r: any) => r?.success && setElsewhere(r.items)).catch(() => {});
  const loadCross = () => {
    loadElsewhere();
    return getCrossRecords().then(setCross).catch(() => {});
  };
  useEffect(() => {
    loadCross();
    // Prices or offers changed on the sites themselves: read back now.
    chrome.runtime.sendMessage({ type: 'SP_SWEEP_CROSSLIST' }).then(() => loadCross()).catch(() => {});
  }, []);
  useRuntimeEvent(['SP_CROSSLIST_CHANGED'], loadCross);
  const [markets, setMarkets] = useState<Market[]>([]);
  useEffect(() => {
    connectedMarkets().then(setMarkets).catch(() => {});
  }, []);
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<'price-desc' | 'price-asc' | 'recent'>('price-desc');
  const [crossBusy, setCrossBusy] = useState<string | null>(null);
  // Other sites price in USD: shown in the display currency, the USD amount beside.
  const usdRate = useUsdRate();
  const [crossErr, setCrossErr] = useState<string | null>(null);

  // The price editor under a card: list on one more site, reprice there, or take it off.
  const [edit, setEdit] = useState<{ id: string; market: Market; value: string; floor: number } | null>(null);

  const openEdit = async (l: MyListing, m: Market) => {
    setCrossErr(null);
    const floor = await floorCents(l.price);
    if (floor === null) return setCrossErr(L.error);
    const current = cross[l.itemId]?.[m]?.priceCents;
    const proposed = current ?? (await priceFor(l.price, (await getCrossPrefs()).markups[m] ?? 0)) ?? floor;
    if (!usdRate) return setCrossErr(L.error);
    // Typed in the display currency, sent in USD.
    setEdit({ id: l.id, market: m, value: usdCentsToDisplayInput(Math.max(proposed, floor), usdRate), floor });
  };

  const run = async (l: MyListing, m: Market, what: 'publish' | 'update' | 'remove') => {
    if (!edit) return;
    const cents = displayToUsdCents(edit.value, usdRate) ?? NaN;
    setCrossBusy(`${l.id}:${m}`);
    setCrossErr(null);
    try {
      if (what === 'remove') {
        await removeFrom(l.itemId, m);
      } else if (!(cents >= edit.floor)) {
        throw new Error(L.mkMin(usdInDisplay(edit.floor, usdRate) ?? usd(edit.floor)));
      } else if (what === 'update') {
        await repriceOn(l.itemId, m, cents, l.price);
      } else {
        const game = (GAME_KEYS.includes(l.game) ? l.game : 'cs2') as NewListing['game'];
        const [r] = await crossList([{ itemId: l.itemId, itemName: l.itemName, itemImage: l.itemImage ?? '', game, price: l.price }], [m], 0, cents);
        if (r?.failed.length) throw new Error(L.mkReason(MARKET_LABEL[m], r.failed[0].code, r.failed[0].message));
      }
      setEdit(null);
    } catch (e) {
      setCrossErr(`${MARKET_LABEL[m]} : ${errorMessage(e, L.error)}`);
    } finally {
      setCrossBusy(null);
      await loadCross();
    }
  };

  // The OpnSkin price itself, typed in the display currency.
  const [ownEdit, setOwnEdit] = useState<{ id: string; value: string } | null>(null);
  const [ownErr, setOwnErr] = useState<string | null>(null);
  const saveOwnPrice = async (l: MyListing) => {
    if (!ownEdit) return;
    const eur = Math.round((Number(ownEdit.value.replace(',', '.')) / getDisplayRate()) * 100) / 100;
    if (priceError(eur, market.get(l.id) ?? null)) return setOwnErr(L.priceInvalid);
    setBusy(l.id);
    setOwnErr(null);
    try {
      await updateOfferPrice(l.id, eur);
      setOwnEdit(null);
      await load(true);
    } catch (e) {
      setOwnErr(errorMessage(e, L.error));
    } finally {
      setBusy(null);
    }
  };

  // On sale elsewhere only: a new price there, or off that site.
  const [elseEdit, setElseEdit] = useState<{ asset: string; market: Market; value: string } | null>(null);
  const runElsewhere = async (it: ElsewhereItem, m: Market, what: 'update' | 'remove') => {
    const cents = what === 'update' ? displayToUsdCents(elseEdit?.value ?? '', usdRate) : null;
    if (what === 'update' && !cents) return setBackErr(L.priceInvalid);
    setCrossBusy(`${it.asset}:${m}`);
    setBackErr(null);
    try {
      if (cents) await repriceElsewhere(it, m, cents);
      else await removeElsewhere(it, m);
      setElseEdit(null);
    } catch (e) {
      setBackErr(`${MARKET_LABEL[m]} : ${errorMessage(e, L.error)}`);
    } finally {
      setCrossBusy(null);
      await loadCross();
    }
  };

  // Removing a listing also on sale elsewhere: the seller says whether only OpnSkin, or everywhere.
  const [askRemove, setAskRemove] = useState<string | null>(null);
  const remove = async (l: MyListing, everywhere = false) => {
    if (!everywhere && cross[l.itemId] && askRemove !== l.id) return setAskRemove(l.id);
    setAskRemove(null);
    setBusy(l.id);
    try {
      await delistOffer(l.id);
      if (everywhere && cross[l.itemId]) await delistElsewhere(l.itemId).catch(() => {});
      await load(true);
      await loadCross();
    } finally {
      setBusy(null);
    }
  };

  // On sale elsewhere only (taken off OpnSkin, still on another site): back on OpnSkin in one tap.
  const [backPrice, setBackPrice] = useState<Record<string, string>>({});
  const [backBusy, setBackBusy] = useState<string | null>(null);
  const [backErr, setBackErr] = useState<string | null>(null);
  const [backSetup, setBackSetup] = useState<{ asset: string; code: SetupCode } | null>(null);
  /** The lowest price it has elsewhere, in the display currency: OpnSkin starts no dearer. */
  const lowestElsewhere = (it: ElsewhereItem): string => {
    const cents = marketsOf(it).map((m) => it[m]!).filter((c) => c > 0);
    return cents.length && usdRate ? usdCentsToDisplayInput(Math.min(...cents), usdRate) : '';
  };
  const backOnOpnSkin = async (asset: string, rec: ElsewhereItem) => {
    const typed = backPrice[asset] ?? lowestElsewhere(rec);
    const n = Number(typed.replace(',', '.'));
    if (!(n > 0)) return setBackErr(L.priceInvalid);
    setBackBusy(asset);
    setBackErr(null);
    try {
      const eur = Math.round((n / getDisplayRate()) * 100) / 100;
      const res = await createListings([{ itemId: asset, itemName: rec.name, itemImage: rec.image ?? '', game: 'cs2', price: eur }]);
      if (!res.results[0]?.success) throw new Error(res.results[0]?.error ?? L.error);
      invalidate('listings', 'picks', 'state');
      await load(true);
      // Its listing there is now followed with it (taken in on the next pass).
      chrome.runtime.sendMessage({ type: 'SP_SWEEP_CROSSLIST' }).then(() => loadCross()).catch(() => {});
    } catch (e) {
      if (e instanceof ApiError && e.code && ['SELLER_SETUP_REQUIRED', 'EMAIL_REQUIRED', 'SELLER_COUNTRY_REQUIRED'].includes(e.code)) setBackSetup({ asset, code: e.code as SetupCode });
      else setBackErr(errorMessage(e, L.error));
    } finally {
      setBackBusy(null);
    }
  };

  const relist = async (e: AutoDelistEntry) => {
    setBusy(e.offerId);
    try {
      const game = (GAME_KEYS.includes(e.game) ? e.game : 'cs2') as NewListing['game'];
      const res = await createListings([{ itemId: e.itemId, itemName: e.itemName, itemImage: e.itemImage ?? '', game, price: e.price }]);
      if (res.results[0]?.success) await markRelisted(e.offerId);
      await load(true);
    } finally {
      setBusy(null);
    }
  };

  const checkNow = async () => {
    setChecking(true);
    await chrome.runtime.sendMessage({ type: 'SP_SWEEP_LISTINGS' }).catch(() => {});
    await load(true);
    setChecking(false);
  };

  // Only what is on sale is managed here: a sold listing is in Trades, never in this list.
  const live = (listings ?? []).filter((l) => l.status === 'AVAILABLE');

  // Filters: one tap narrows the list, each with its count; search and sort on top.
  const isAbove = (l: MyListing) => {
    const ref = market.get(l.id);
    return l.status === 'AVAILABLE' && !!ref && l.price > ref * ABOVE;
  };
  const FILTERS: Array<{ k: Filter; label: string; test: (l: MyListing) => boolean }> = [
    { k: 'all', label: L.fAll, test: () => true },
    { k: 'above', label: L.fAbove, test: isAbove },
    ...MARKETS.map((m) => ({ k: m, label: MARKET_LABEL[m], test: (l: MyListing) => !!cross[l.itemId]?.[m] })),
    { k: 'solo', label: L.fOnlyOpnskin, test: (l) => !cross[l.itemId] },
  ];
  const all = live;
  const counts = new Map(FILTERS.map((f) => [f.k, all.filter(f.test).length]));
  const shown = useMemo(() => {
    const f = FILTERS.find((x) => x.k === filter) ?? FILTERS[0];
    const q = query.trim().toLowerCase();
    const rows = all.filter((l) => f.test(l) && (!q || l.itemName.toLowerCase().includes(q)));
    if (sort === 'price-desc') rows.sort((a, b) => b.price - a.price);
    else if (sort === 'price-asc') rows.sort((a, b) => a.price - b.price);
    else rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return rows;
  }, [listings, cross, market, filter, query, sort]);

  // The last item on sale elsewhere only went to OpnSkin: the tabs go, back on the main view.
  useEffect(() => {
    const onOpn = new Set(live.map((l) => l.itemId));
    if (tab === 'elsewhere' && !elsewhere.some((it) => !onOpn.has(it.asset))) setTab('opnskin');
  }, [elsewhere, listings, tab]);

  return (
    <>
      <SubHeader title={L.tabListings} onBack={onBack} />
      <div class="scroll">
        <div class="view">
          {/* One line of figures, one line for auto-delist: the room goes to the listings. */}
          <div class="lstats">
            <span><b class="num">{listings === null ? '—' : live.length}</b> {L.onSale.toLowerCase()} · <b class="num">{formatPrice(live.reduce((sum, l) => sum + l.price, 0))}</b></span>
            <span><b class="num">{monthSales.count}</b> {L.soldMonth.toLowerCase()} · <b class="num">{formatPrice(monthSales.total)}</b></span>
          </div>
          <div class="lauto">
            <IconBolt size={14} />
            <span class="lauto-t" title={L.autoDelistSub}>{L.autoDelist}</span>
            {settings.autoDelist && (
              <button class="icon-btn" title={L.checkNow} onClick={checkNow} disabled={checking}>
                {checking ? <Spinner /> : <IconSync size={14} />}
              </button>
            )}
            <Toggle checked={settings.autoDelist} onChange={(v) => onSettings({ autoDelist: v })} label={L.autoDelist} />
          </div>
          {log.length > 0 && (
            <details class="llog">
              <summary>{L.autoDelisted} <span class="count">{log.length}</span></summary>
              <div class="feed">
                {log.slice(0, 10).map((e) => (
                  <div class="ev">
                    <Thumb src={e.itemImage} />
                    <span class="ev-main">
                      <span class="ev-t">{e.itemName}</span>
                      <span class="ev-s">
                        {L.ago(minutesAgo(e.at) ?? 0)} · Steam #{e.tradeOfferId}
                        {!e.ok && <span class="pill bad">{L.delistRefused}</span>}
                      </span>
                    </span>
                    <span class="ev-r">
                      <span class="num">{formatPrice(e.price)}</span>
                      {e.ok && !e.relisted && (
                        <button class="mini" onClick={() => relist(e)} disabled={busy === e.offerId}>
                          {busy === e.offerId ? <Spinner /> : L.relist}
                        </button>
                      )}
                      {e.relisted && <span class="pill blue">{L.relisted}</span>}
                    </span>
                  </div>
                ))}
              </div>
            </details>
          )}

          <section class="block">
            {(() => {
              const onOpn = new Set(live.map((l) => l.itemId));
              const nElse = elsewhere.filter((it) => !onOpn.has(it.asset)).length;
              // Only one view: no tabs. As soon as something is on sale elsewhere only, it shows here, counted.
              if (!nElse) {
                return (
                  <header class="block-h">
                    <span class="label">{L.myListings}</span>
                    <span class="count">{live.length}</span>
                  </header>
                );
              }
              return (
                <div class="seg lseg" role="tablist">
                  <span class="ind" style={{ transform: `translateX(${tab === 'elsewhere' ? 100 : 0}%)` }} />
                  <button role="tab" aria-selected={tab === 'opnskin'} class={tab === 'opnskin' ? 'on' : ''} onClick={() => setTab('opnskin')}>
                    {L.tabOnOpnSkin} <span class="n">{live.length}</span>
                  </button>
                  <button role="tab" aria-selected={tab === 'elsewhere'} class={tab === 'elsewhere' ? 'on' : ''} onClick={() => setTab('elsewhere')}>
                    {L.tabElsewhere} <span class="n">{nElse}</span>
                  </button>
                </div>
              );
            })()}
            {tab === 'opnskin' && listings !== null && all.length > 0 && (
              <>
                <div class="toolbar">
                  <label class="search">
                    <IconSearch size={15} />
                    <input value={query} placeholder={L.search} onInput={(e) => setQuery((e.target as HTMLInputElement).value)} />
                  </label>
                  <select class="sselect" value={sort} onChange={(e) => setSort((e.currentTarget as HTMLSelectElement).value as typeof sort)} aria-label={L.sortBy}>
                    <option value="price-desc">{L.sortPriceDesc}</option>
                    <option value="price-asc">{L.sortPriceAsc}</option>
                    <option value="recent">{L.sortRecent}</option>
                  </select>
                </div>
                <div class="lfilters" role="tablist">
                  {FILTERS.filter((f) => f.k === 'all' || f.k === filter || (counts.get(f.k) ?? 0) > 0).map((f) => (
                    <button role="tab" aria-selected={filter === f.k} class={`chip ${filter === f.k ? 'on' : ''}`} onClick={() => setFilter(f.k)}>
                      {f.label} <span class="n">{counts.get(f.k) ?? 0}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
            {tab !== 'opnskin' ? null : listings === null ? (
              <div class="skeleton">{Array.from({ length: 4 }, () => <div class="sk-row" />)}</div>
            ) : all.length === 0 ? (
              <div class="empty">{L.noListings}</div>
            ) : shown.length === 0 ? (
              <div class="empty">{L.noMatch}</div>
            ) : (
              <div class="lcards">
                {shown.map((l) => {
                  const ref = market.get(l.id);
                  const above = isAbove(l) && ref ? (l.price - ref) / ref : null;
                  const { title, wear } = splitName(l.itemName);
                  return (
                    <article class="lcard relief">
                      <div class="lcard-top">
                        <span class="lcard-img">{l.itemImage ? <img src={l.itemImage} alt="" loading="lazy" /> : null}</span>
                        <span class="lcard-main">
                          <span class="lcard-t" title={l.itemName}>{title}</span>
                          <span class="lcard-s">
                            {wear && <span>{wear}</span>}
                            {above !== null && <span class="pill blue">{L.aboveMarket(`+${Math.round(above * 100)} %`)}</span>}
                          </span>
                        </span>
                        {l.status === 'AVAILABLE' ? (
                          <button
                            class="num lcard-price edit"
                            title={L.editPrice}
                            aria-label={`${L.editPrice} (${formatPrice(l.price)})`}
                            aria-expanded={ownEdit?.id === l.id}
                            onClick={() => { setOwnErr(null); setOwnEdit(ownEdit?.id === l.id ? null : { id: l.id, value: (l.price * getDisplayRate()).toFixed(2) }); }}
                          >
                            {formatPrice(l.price)}
                          </button>
                        ) : (
                          <b class="num lcard-price">{formatPrice(l.price)}</b>
                        )}
                      </div>
                      <div class="lcard-act">
                        <span class="xl">
                          {MARKETS
                            .filter((m) => (markets.includes(m) && takesGame(m, l.game)) || cross[l.itemId]?.[m])
                            .map((m) => {
                              const on = !!cross[l.itemId]?.[m];
                              const b = crossBusy === `${l.id}:${m}`;
                              const p = cross[l.itemId]?.[m]?.priceCents;
                              // Cheaper there than on OpnSkin: shown, the seller decides (one click opens the price).
                              const under = on && p != null && p > 0 && usdRate != null && p < Math.ceil(l.price * usdRate * 100);
                              return (
                                <button
                                  class={`xchip ${on ? 'on' : ''} ${under ? 'under' : ''} ${edit?.id === l.id && edit.market === m ? 'open' : ''}`}
                                  disabled={!!crossBusy || !markets.includes(m)}
                                  title={under ? L.mkUnder(MARKET_LABEL[m]) : on ? L.mkRemoveFrom(MARKET_LABEL[m]) : L.mkAddTo(MARKET_LABEL[m])}
                                  onClick={() => (edit?.id === l.id && edit.market === m ? setEdit(null) : openEdit(l, m))}
                                >
                                  {b ? <Spinner /> : on ? '✓' : '+'} <MarketMark m={m} />{MARKET_LABEL[m]}
                                  {under && (
                                    <svg class="under-mark" viewBox="0 0 10 10" aria-hidden="true"><path d="M5 2v6M2.5 5.5 5 8l2.5-2.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" /></svg>
                                  )}
                                  {on && p != null && p > 0 && (
                                    <span class="num" title={`${usd(p)} ${L.mkOnSite(MARKET_LABEL[m])}`}>
                                      {usdInDisplay(p, usdRate) ?? usd(p)}
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                        </span>
                        <span class="lcard-btns">
                          {above !== null && ref && (
                            <button class="mini" onClick={() => toMarket(l, ref)} disabled={busy === l.id}>
                              {busy === l.id ? <Spinner /> : `${L.toMarket} · ${formatPrice(ref)}`}
                            </button>
                          )}
                          {askRemove === l.id ? (
                            <>
                              <button class="mini ghost" onClick={() => remove(l)} disabled={busy === l.id}>{L.removeOpnOnly}</button>
                              <button class="mini" onClick={() => remove(l, true)} disabled={busy === l.id}>{L.removeEverywhere}</button>
                              <button class="mini ghost" onClick={() => setAskRemove(null)}>{L.cancel}</button>
                            </>
                          ) : (
                            <button class="mini ghost" onClick={() => remove(l)} disabled={busy === l.id}>
                              {busy === l.id && above === null ? <Spinner /> : L.delist}
                            </button>
                          )}
                        </span>
                      </div>
                      {ownEdit?.id === l.id && (
                        <div class="xedit">
                          <label class="xprice">
                            <span>{L.priceOnOpnSkin}</span>
                            <span class="xin">{displaySymbol()}<input inputMode="decimal" value={ownEdit.value} onInput={(e) => setOwnEdit({ ...ownEdit, value: (e.target as HTMLInputElement).value })} /></span>
                          </label>
                          {ownErr && <span class="xmin err">{ownErr}</span>}
                          <span class="xbtns">
                            <button class="mini ghost" onClick={() => setOwnEdit(null)}>{L.cancel}</button>
                            <button class="mini primary" disabled={busy === l.id} onClick={() => saveOwnPrice(l)}>{busy === l.id ? <Spinner /> : L.mkUpdate}</button>
                          </span>
                        </div>
                      )}
                      {edit?.id === l.id && (() => {
                        const m = edit.market;
                        const on = !!cross[l.itemId]?.[m];
                        const cents = displayToUsdCents(edit.value, usdRate) ?? NaN;
                        const low = !(cents >= edit.floor);
                        const b = crossBusy === `${l.id}:${m}`;
                        return (
                          <div class="xedit">
                            <label class="xprice">
                              <span>{L.mkPriceOn(MARKET_LABEL[m])}</span>
                              <span class="xin">{displaySymbol()}<input inputMode="decimal" value={edit.value} onInput={(e) => setEdit({ ...edit, value: (e.target as HTMLInputElement).value })} /></span>
                              {!displayIsUsd() && Number.isFinite(cents) && cents > 0 && (
                                <span class="xeq">= {usd(cents)} {L.mkThere(MARKET_LABEL[m])}</span>
                              )}
                            </label>
                            <span class={`xmin ${low ? 'err' : ''}`}>{L.mkMin(usdInDisplay(edit.floor, usdRate) ?? usd(edit.floor))}</span>
                            <span class="xbtns">
                              {on && <button class="mini ghost" disabled={b} onClick={() => run(l, m, 'remove')}>{L.mkRemove}</button>}
                              <button class="mini primary" disabled={b || low} onClick={() => run(l, m, on ? 'update' : 'publish')}>
                                {b ? <Spinner /> : on ? L.mkUpdate : L.mkPublish}
                              </button>
                            </span>
                          </div>
                        );
                      })()}
                    </article>
                  );
                })}
              </div>
            )}
            {crossErr && <p class="err">{crossErr}</p>}

          {tab === 'elsewhere' && (() => {
            const onOpn = new Set(live.map((l) => l.itemId));
            const shownElsewhere = elsewhere.filter((it) => !onOpn.has(it.asset));
            if (!shownElsewhere.length) return <div class="empty">{L.elsewhereNone}</div>;
            return (
              <>
                <p class="sub">{L.elsewhereOnlySub}</p>
                <div class="lcards">
                  {shownElsewhere.map((rec) => {
                    const asset = rec.asset;
                    const { title, wear } = splitName(rec.name);
                    return (
                      <article class="lcard relief">
                        <div class="lcard-top">
                          <span class="lcard-img">{rec.image ? <img src={rec.image} alt="" loading="lazy" /> : null}</span>
                          <span class="lcard-main">
                            <span class="lcard-t" title={rec.name}>{title}</span>
                            <span class="lcard-s">
                              {wear && <span>{wear}</span>}
                              {marketsOf(rec).map((m) => (
                                <button
                                  class={`xchip on ${elseEdit?.asset === asset && elseEdit.market === m ? 'open' : ''}`}
                                  disabled={!!crossBusy || !markets.includes(m)}
                                  title={L.mkPriceOn(MARKET_LABEL[m])}
                                  onClick={() => { setBackErr(null); setElseEdit(elseEdit?.asset === asset && elseEdit.market === m ? null : { asset, market: m, value: usdCentsToDisplayInput(rec[m]!, usdRate) }); }}
                                >
                                  {crossBusy === `${asset}:${m}` ? <Spinner /> : <MarketMark m={m} />}{MARKET_LABEL[m]}
                                  {rec[m]! > 0 && <span class="num">{usdInDisplay(rec[m]!, usdRate) ?? usd(rec[m]!)}</span>}
                                </button>
                              ))}
                            </span>
                          </span>
                        </div>
                        {elseEdit?.asset === asset && (
                          <div class="xedit">
                            <label class="xprice">
                              <span>{L.mkPriceOn(MARKET_LABEL[elseEdit.market])}</span>
                              <span class="xin">{displaySymbol()}<input inputMode="decimal" value={elseEdit.value} onInput={(e) => setElseEdit({ ...elseEdit, value: (e.target as HTMLInputElement).value })} /></span>
                            </label>
                            <span class="xbtns">
                              <button class="mini ghost" disabled={!!crossBusy} onClick={() => runElsewhere(rec, elseEdit.market, 'remove')}>{L.mkRemove}</button>
                              <button class="mini primary" disabled={!!crossBusy} onClick={() => runElsewhere(rec, elseEdit.market, 'update')}>{L.mkUpdate}</button>
                            </span>
                          </div>
                        )}
                        <div class="xedit">
                          <label class="xprice">
                            <span>{L.priceOnOpnSkin}</span>
                            <span class="xin">
                              {displaySymbol()}
                              <input inputMode="decimal" value={backPrice[asset] ?? lowestElsewhere(rec)} onInput={(e) => setBackPrice({ ...backPrice, [asset]: (e.target as HTMLInputElement).value })} />
                            </span>
                          </label>
                          <span class="xbtns">
                            <button class="mini primary" disabled={!!backBusy} onClick={() => backOnOpnSkin(asset, rec)}>
                              {backBusy === asset ? <Spinner /> : L.backOnOpnSkin}
                            </button>
                          </span>
                        </div>
                        {backSetup?.asset === asset && (
                          <SetupStep code={backSetup.code} onDone={() => { setBackSetup(null); backOnOpnSkin(asset, rec); }} />
                        )}
                      </article>
                    );
                  })}
                </div>
                {backErr && <p class="err">{backErr}</p>}
              </>
            );
          })()}
          </section>
        </div>
      </div>
    </>
  );
}
