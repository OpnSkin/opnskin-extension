/**
 * What the Sell and Top picks screens share: the seller-setup steps the site asks
 * for before a first listing, and the bar that lists the selection.
 */

import { errorMessage } from '../utils/errors';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { L } from './i18n';
import { SELLER_COUNTRIES, countryName, Spinner, Thumb, Toggle, MarketMark } from './shared';
import {
  ApiError,
  createListings,
  getFeePreview,
  setPayoutCountry,
  updateProfile,
  type FeePreview,
  type NewListing,
} from '../api/opnskin-client';
import { fetchOwnTradeUrl } from '../steam/own-account';
import { cached, useCached, invalidate, TTL } from './cache';
import { formatPrice, getDisplayRate } from '../core/format';
import { IconSteam, IconCheck } from './icons';
import { connectedMarkets, MARKET_LABEL, takesGame, type Market } from '../markets/keys';
import { displaySymbol, displayToUsdCents, usd as fmtUsd, useUsdRate } from './usd';
import { fetchMarketPrices, MARKET_FEE_PCT, opnskinPriceUnder, undercut, type MarketPriceMap, type PriceMode } from '../markets/market-prices';
import { sendCompanion, type PriceMap } from '../core/messages';
import { crossList, crossSummary, getCrossPrefs, getCrossRecords, marketsOf, setCrossPrefs, type CrossResult, type ElsewhereItem } from '../markets/crosslist';

export type SetupCode = 'SELLER_SETUP_REQUIRED' | 'EMAIL_REQUIRED' | 'SELLER_COUNTRY_REQUIRED';
const SETUP_CODES = new Set<string>(['SELLER_SETUP_REQUIRED', 'EMAIL_REQUIRED', 'SELLER_COUNTRY_REQUIRED']);

/** One missing piece of the seller profile, filled in place, then the listing is retried. */
export function SetupStep({ code, onDone }: { code: SetupCode; onDone: () => void }) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      if (code === 'SELLER_SETUP_REQUIRED') await updateProfile({ tradeUrl: value.trim() });
      else if (code === 'EMAIL_REQUIRED') await updateProfile({ email: value.trim() });
      else await setPayoutCountry(value);
      onDone();
    } catch (e) {
      setError(errorMessage(e, L.error));
    } finally {
      setBusy(false);
    }
  };

  const fetchTrade = async () => {
    setBusy(true);
    setError(null);
    const r = await fetchOwnTradeUrl();
    setBusy(false);
    if (r) setValue(r.tradeUrl);
    else setError(L.tradeNotFound);
  };

  const title = code === 'SELLER_SETUP_REQUIRED' ? L.setupTradeTitle : code === 'EMAIL_REQUIRED' ? L.setupEmailTitle : L.setupCountryTitle;
  const sub = code === 'SELLER_SETUP_REQUIRED' ? L.setupTradeSub : code === 'EMAIL_REQUIRED' ? L.setupEmailSub : L.setupCountrySub;

  return (
    <div class="setup relief">
      <div class="setup-h">{title}</div>
      <p class="sub">{sub}</p>
      {code === 'SELLER_SETUP_REQUIRED' && (
        <>
          <button class="btn" onClick={fetchTrade} disabled={busy}>
            <IconSteam size={16} /> {L.fetchTrade}
          </button>
          <input class="field mono" value={value} placeholder="https://steamcommunity.com/tradeoffer/new/?partner=…" onInput={(e) => setValue((e.target as HTMLInputElement).value)} />
        </>
      )}
      {code === 'EMAIL_REQUIRED' && (
        <input class="field" type="email" value={value} placeholder="email@exemple.com" onInput={(e) => setValue((e.target as HTMLInputElement).value)} />
      )}
      {code === 'SELLER_COUNTRY_REQUIRED' && (
        <select class="field" value={value} onChange={(e) => setValue((e.target as HTMLSelectElement).value)}>
          <option value="">{L.choose}</option>
          {SELLER_COUNTRIES.map((c) => ({ c, n: countryName(c) }))
            .sort((a, b) => a.n.localeCompare(b.n))
            .map(({ c, n }) => <option value={c}>{n}</option>)}
        </select>
      )}
      {error && <p class="err">{error}</p>}
      <button class="btn primary" onClick={save} disabled={busy || !value.trim()}>
        {busy ? <Spinner /> : <IconCheck size={16} />} {L.save}
      </button>
    </div>
  );
}

export function useFeePreview(): FeePreview | null {
  return useCached<FeePreview>('fee', TTL.fee, getFeePreview).data ?? null;
}

function feeRate(fee: FeePreview | null): number {
  if (fee?.freeWindow?.feeFree) return 0;
  return typeof fee?.currentFeeRate === 'number' ? fee.currentFeeRate : 2;
}

const MODES: PriceMode[] = ['same', 'low', 'free'];

/** The sum of prices in EUR, or `none` as soon as one is unknown. */
const sumOr = (prices: Array<number | null>, none: string) => (prices.every((p) => p !== null && p > 0) ? formatPrice(prices.reduce<number>((t, p) => t + p!, 0)) : <span class="unk">{none}</span>);

export interface Chip {
  label: string;
  on?: boolean;
  onClick: () => void;
}

/**
 * Selling, the wallet way: a floating pill sums up the selection, and opens a
 * sheet with the items stacked, the price shortcuts, total, fee and net, and
 * one big button. Setup errors from the site become a step inside the sheet.
 */
/** What to say of the other sites after a listing; client: the site whose own extension is missing. */
export interface ListedNote {
  text: string;
  failed: boolean;
  client?: Market;
}

export function SellFlow({
  items,
  invalid,
  chips,
  live,
  onReprice,
  onConnect,
  onListed,
}: {
  items: NewListing[];
  invalid: boolean;
  chips: Chip[];
  /** Live pricing switch, on the Sell screen only. */
  live?: { value: boolean; set: (v: boolean) => void };
  /** New OpnSkin prices (EUR) by item id, set from the sheet. */
  onReprice: (prices: Record<string, number>) => void;
  /** Opens the settings, where the other sites are connected. */
  onConnect: () => void;
  /** `note`: what happened on the other marketplaces (cross-listing), for the toast. */
  onListed: (created: number, listedIds: string[], note?: ListedNote) => void;
}) {
  const fee = useFeePreview();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [setup, setSetup] = useState<SetupCode | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Cross-listing: the other marketplaces the seller connected (Settings).
  const [connected, setConnected] = useState<Market[] | null>(null);
  // Only the sites that take every selected item's game.
  const markets = useMemo(() => (connected ?? []).filter((m) => items.every((i) => takesGame(m, i.game))), [connected, items]);
  const [also, setAlso] = useState<Set<Market>>(new Set());
  // How prices there are chosen, one choice for every site.
  const [mode, setMode] = useState<PriceMode>('same');
  // "I choose", several items: a markup over the OpnSkin price, per site.
  const [markups, setMarkups] = useState<Partial<Record<Market, number>>>({});
  // "I choose", one item: its price per site, typed in the display currency.
  const [typed, setTyped] = useState<Partial<Record<Market, string>>>({});
  const [typedOwn, setTypedOwn] = useState<string | null>(null);
  // The cheapest listing of each item there, and on OpnSkin. Null while loading.
  const [cheapest, setCheapest] = useState<MarketPriceMap | null>(null);
  const [ownCheapest, setOwnCheapest] = useState<PriceMap>({});
  const usdRate = useUsdRate();
  // Where each item is already on sale (made by hand there, or by the extension): never listed there twice.
  const [already, setAlready] = useState<Record<string, Market[]>>({});

  useEffect(() => {
    if (items.length === 0) setOpen(false);
  }, [items.length]);

  // The sites the seller connected (Settings), and the last choices made here.
  useEffect(() => {
    if (!open) return;
    connectedMarkets().then(setConnected).catch(() => setConnected([]));
    Promise.all([
      getCrossRecords().catch(() => ({})),
      chrome.runtime.sendMessage({ type: 'SP_ELSEWHERE_ONLY' }).catch(() => null) as Promise<{ items?: ElsewhereItem[] } | null>,
    ]).then(([records, r]) => {
      const map: Record<string, Market[]> = {};
      const mark = (asset: string, m: Market) => (map[asset] ??= []).includes(m) || map[asset].push(m);
      for (const [asset, rec] of Object.entries(records)) {
        for (const m of marketsOf(rec)) mark(asset, m);
      }
      for (const it of r?.items ?? []) {
        for (const m of marketsOf(it)) mark(it.asset, m);
      }
      setAlready(map);
    });
    getCrossPrefs().then((p) => {
      setAlso(new Set(p.markets));
      setMarkups(p.markups);
      setMode(p.mode ?? (Object.values(p.markups).some((x) => x > 0) ? 'free' : 'same'));
    }).catch(() => {});
  }, [open]);

  // Another selection: what was typed was for the previous item.
  const selected = items.map((i) => i.itemId).join();
  useEffect(() => {
    setTyped({});
    setTypedOwn(null);
  }, [selected]);

  const names = [...new Set(items.map((i) => i.itemName))].sort();
  const comparing = open && markets.length > 0;
  useEffect(() => {
    if (!comparing) return;
    let live = true;
    setCheapest(null);
    // No answer (offline, server busy) reads as "unknown": selling goes on without the comparison.
    cached(`market-prices:${names.join('|')}`, TTL.marketPrices, () => fetchMarketPrices(names))
      .catch(() => ({}) as MarketPriceMap)
      .then((p) => live && setCheapest(p));
    sendCompanion<PriceMap>({ type: 'CP_GET_PRICES', appId: 730, names })
      .then((p) => live && setOwnCheapest(p ?? {}))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [comparing, names.join('|')]);

  const savePrefs = (p: { markets?: Market[]; markups?: Partial<Record<Market, number>>; mode?: PriceMode }) => {
    setCrossPrefs(p).catch(() => {});
  };
  const toggleAlso = (m: Market) => {
    const next = new Set(also);
    if (next.has(m)) next.delete(m);
    else next.add(m);
    setAlso(next);
    savePrefs({ markets: [...next] });
  };
  const pickMode = (next: PriceMode) => {
    setMode(next);
    savePrefs({ mode: next });
  };
  const setMarkupFor = (m: Market, pct: number) => {
    const next = { ...markups, [m]: Math.min(200, Math.max(0, Math.round(pct * 10) / 10)) };
    setMarkups(next);
    savePrefs({ markups: next });
  };

  const one = items.length === 1;
  const toList = (m: Market) => items.filter((i) => !already[i.itemId]?.includes(m));
  const floorOf = (i: NewListing) => (usdRate ? Math.ceil(i.price * usdRate * 100) : null);
  /** The price of an item on a site, in USD cents. Null without a rate, NaN when what is typed is not a price. */
  const centsOn = (m: Market, i: NewListing): number | null => {
    const floor = floorOf(i);
    if (floor === null || !usdRate) return null;
    if (mode === 'low') {
      const there = cheapest?.[i.itemName]?.[m];
      return there ? undercut(there.p, usdRate) : floor;
    }
    if (mode === 'same') return floor;
    if (one && typed[m] !== undefined) return displayToUsdCents(typed[m]!, usdRate) ?? NaN;
    return Math.max(floor, Math.round(i.price * (1 + (markups[m] ?? 0) / 100) * usdRate * 100));
  };
  const chosen = markets.filter((m) => also.has(m) && toList(m).length > 0);
  const notAPrice = chosen.some((m) => toList(m).some((i) => Number.isNaN(centsOn(m, i))));
  // OpnSkin is never the dearer: a lower price elsewhere waits until OpnSkin comes down too.
  const under = chosen.filter((m) => toList(m).some((i) => (centsOn(m, i) ?? Infinity) < (floorOf(i) ?? 0)));
  const lowered: Record<string, number> = {};
  if (usdRate) {
    for (const i of items) {
      const lowest = Math.min(...chosen.filter((m) => toList(m).includes(i)).map((m) => centsOn(m, i) ?? Infinity));
      if (lowest < (floorOf(i) ?? 0)) lowered[i.itemId] = opnskinPriceUnder(lowest, usdRate);
    }
  }
  const crossInvalid = notAPrice || under.length > 0 || (mode === 'low' && chosen.length > 0 && cheapest === null);
  const loweredTotal = items.reduce((s, i) => s + (lowered[i.itemId] ?? i.price), 0);
  const unknownThere = mode === 'low' && cheapest ? chosen.filter((m) => toList(m).some((i) => !cheapest[i.itemName]?.[m])) : [];

  const total = items.reduce((s, i) => s + i.price, 0);
  const rate = feeRate(fee);
  const net = total * (1 - rate / 100);

  const submit = async () => {
    if (items.length === 0 || invalid || crossInvalid) return;
    setBusy(true);
    setError(null);
    try {
      const res = await createListings(items);
      invalidate('listings', 'picks', 'state');
      const ok = res.results.filter((r) => r.success).map((r) => r.itemId);
      let note: ListedNote | undefined;
      if (chosen.length && ok.length) {
        // Listed on OpnSkin: now on the other sites, at the prices of the table.
        const results: CrossResult[] = [];
        for (const m of chosen) {
          // Already on sale there: left as it is (taken in just below), never listed twice.
          const rows = toList(m).filter((i) => ok.includes(i.itemId));
          if (!rows.length) continue;
          // Same price as OpnSkin: left to crossList, at the rate of the moment.
          const exact: Record<string, number> = {};
          for (const i of rows) {
            const cents = centsOn(m, i);
            if (cents !== null && cents !== floorOf(i)) exact[i.itemId] = cents;
          }
          results.push(...(await crossList(rows, [m], 0, exact)));
        }
        if (results.length) note = { text: crossSummary(results, MARKET_LABEL, L.mkListedN, L.mkFailedN, L.mkReason), failed: results.some((r) => r.failed.length > 0), client: results.find((r) => r.failed[0]?.code === 'CLIENT_MISSING')?.market };
      }
      if (ok.length && Object.keys(already).some((a) => ok.includes(a))) {
        // Its listings already on the other sites are followed with it from now on.
        chrome.runtime.sendMessage({ type: 'SP_SWEEP_CROSSLIST' }).catch(() => {});
      }
      setOpen(false);
      onListed(res.created ?? ok.length, ok, note);
    } catch (e) {
      if (e instanceof ApiError && e.code && SETUP_CODES.has(e.code)) setSetup(e.code as SetupCode);
      else setError(errorMessage(e, L.error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div class={`cont ${items.length && !open ? 'on' : ''}`}>
        <span class="stack-mini">
          {items.slice(0, 3).map((i) => <Thumb src={i.itemImage} rarity={i.rarityCode} />)}
        </span>
        <span class="info">
          <b class="num">{formatPrice(total)}</b>
          <span>{L.selected(items.length)}</span>
        </span>
        <button class="btn primary" onClick={() => setOpen(true)}>{L.cont}</button>
      </div>

      {open && (
        <>
          <div class="dim" onClick={() => !busy && setOpen(false)} />
          <div class="modal" role="dialog" aria-modal="true">
            <div class="grab" />
            <div class="stack">
              {items.slice(0, 3).map((i) => <Thumb src={i.itemImage} rarity={i.rarityCode} />)}
            </div>
            <h3>{one ? items[0].itemName : L.sellN(items.length)}</h3>
            <div class="chips">
              {chips.map((c) => (
                <button class={`chip ${c.on ? 'on' : ''}`} onClick={c.onClick}>{c.label}</button>
              ))}
            </div>
            <div>
              {markets.length === 0 && <div class="kv"><span>{L.totalPrice}</span><b class="num">{formatPrice(total)}</b></div>}
              <div class="kv">
                <span>{L.sellerFee}</span>
                <b class="num">{fee?.freeWindow?.feeFree ? L.feeFree(fee.freeWindow.remaining) : `${rate.toLocaleString()} %`}</b>
              </div>
              {live && (
                <div class="kv">
                  <span>{L.live}</span>
                  <Toggle checked={live.value} onChange={live.set} label={L.live} />
                </div>
              )}
              {markets.length === 0 && <div class="kv"><span>{L.youGet}</span><b class="num ok">{formatPrice(net)}</b></div>}
              {connected && connected.length > markets.length && <p class="hint">{L.mkCs2Only(connected.filter((m) => !markets.includes(m)).map((m) => MARKET_LABEL[m]))}</p>}
              {connected?.length === 0 && (
                <div class="kv also"><span>{L.mkConnectWhy}</span><button class="mini" onClick={onConnect}>{L.mkConnectOne}</button></div>
              )}
            </div>
            {markets.length > 0 && (
              <>
                <div class="seg cmp-seg">
                  <span class="ind" style={{ transform: `translateX(${MODES.indexOf(mode) * 100}%)` }} />
                  {MODES.map((k) => (
                    <button class={mode === k ? 'on' : ''} aria-pressed={mode === k} onClick={() => pickMode(k)}>{L.mkMode[k]}</button>
                  ))}
                </div>
                <table class="cmp">
                  <thead><tr><th>{L.mkSite}</th><th>{L.mkCheapest}</th><th>{L.mkYourPrice}</th><th>{L.youGet}</th></tr></thead>
                  <tbody>
                    <tr>
                      <td><span class="who"><MarketMark m="opnskin" />OpnSkin</span></td>
                      <td>{sumOr(items.map((i) => ownCheapest[i.itemName]?.o ?? null), L.mkNone)}</td>
                      <td>
                        {mode === 'free' && one ? (
                          <label class={`xin ${invalid ? 'bad' : ''}`}>
                            {displaySymbol()}
                            <input
                              inputMode="decimal"
                              value={typedOwn ?? (items[0].price * getDisplayRate()).toFixed(2)}
                              onInput={(e) => {
                                const v = (e.target as HTMLInputElement).value;
                                setTypedOwn(v);
                                const n = Number(v.replace(',', '.'));
                                onReprice({ [items[0].itemId]: Number.isFinite(n) ? Math.round((n / getDisplayRate()) * 100) / 100 : 0 });
                              }}
                              aria-label={L.priceOnOpnSkin}
                            />
                          </label>
                        ) : <b>{formatPrice(total)}</b>}
                      </td>
                      <td>{formatPrice(net)}</td>
                    </tr>
                    {markets.map((m) => {
                      const rows = toList(m);
                      const all = rows.length === 0;
                      const on = also.has(m) && !all;
                      const cents = rows.map((i) => centsOn(m, i));
                      const sum = cents.every((c) => c !== null && !Number.isNaN(c)) ? cents.reduce<number>((t, c) => t + c!, 0) : null;
                      const fee = MARKET_FEE_PCT[m];
                      // At the OpnSkin price: shown as such, not as its rounded dollars converted back.
                      const asOpnSkin = rows.every((i, n) => cents[n] === floorOf(i));
                      const eur = asOpnSkin ? rows.reduce((t, i) => t + i.price, 0) : sum && usdRate ? sum / 100 / usdRate : null;
                      return (
                        <tr class={on ? '' : 'off'}>
                          <td>
                            <button class="who" disabled={all} aria-pressed={on} title={all ? L.mkAlreadyAll(MARKET_LABEL[m]) : undefined} onClick={() => toggleAlso(m)}>
                              <span class="check" aria-pressed={on}>{on && <IconCheck size={12} />}</span>
                              <MarketMark m={m} />{MARKET_LABEL[m]}
                            </button>
                          </td>
                          <td>
                            {cheapest === null ? <span class="sk-cell" /> : sumOr((all ? items : rows).map((i) => {
                              const p = cheapest[i.itemName]?.[m]?.p;
                              return p ? p / 100 : null;
                            }), L.mkUnknown)}
                          </td>
                          {all ? <td colSpan={2}>{L.mkAlreadyShort}</td> : !on ? <td colSpan={2} /> : (
                            <>
                              <td title={sum ? `${fmtUsd(sum)} ${L.mkThere(MARKET_LABEL[m])}` : undefined}>
                                {mode === 'free' ? (
                                  <label class={`xin ${under.includes(m) || cents.some(Number.isNaN) ? 'bad' : ''}`}>
                                    {one ? displaySymbol() : '+'}
                                    <input
                                      inputMode="decimal"
                                      value={one ? typed[m] ?? (eur ? (eur * getDisplayRate()).toFixed(2) : '') : String(markups[m] ?? 0)}
                                      onInput={(e) => {
                                        const v = (e.target as HTMLInputElement).value;
                                        if (one) return setTyped({ ...typed, [m]: v });
                                        const n = Number(v.replace(',', '.'));
                                        if (Number.isFinite(n)) setMarkupFor(m, n);
                                      }}
                                      aria-label={L.mkPriceOn(MARKET_LABEL[m])}
                                    />
                                    {!one && '%'}
                                  </label>
                                ) : mode === 'low' && cheapest === null ? <span class="sk-cell" /> : <b>{eur ? formatPrice(eur) : ''}</b>}
                              </td>
                              <td title={fee === undefined ? L.mkFeeUnknown(MARKET_LABEL[m]) : `${fee} %`}>
                                {fee === undefined ? <span class="unk">{L.mkFeeVaries}</span> : eur && !(mode === 'low' && cheapest === null) ? formatPrice(eur * (1 - fee / 100)) : ''}
                              </td>
                            </>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {under.length > 0 && !notAPrice && (
                  <div class="notice warn">
                    <span class="notice-body">
                      <span>{L.mkUnderOpnSkin(under.map((m) => MARKET_LABEL[m]))}</span>
                      <button class="mini" onClick={() => { setTypedOwn(null); onReprice(lowered); }}>{L.mkLowerOpnSkin(formatPrice(loweredTotal))}</button>
                    </span>
                  </div>
                )}
                {unknownThere.length > 0 && <p class="hint">{L.mkUnknownSame(unknownThere.map((m) => MARKET_LABEL[m]))}</p>}
                {markets.map((m) => {
                  const n = items.length - toList(m).length;
                  return n > 0 && n < items.length && also.has(m) ? <p class="hint">{L.mkAlreadySome(MARKET_LABEL[m], n)}</p> : null;
                })}
                <p class="hint">{L.mkCheapestNote}</p>
              </>
            )}
            {invalid && <p class="err">{L.priceMax}</p>}
            {error && <p class="err">{error}</p>}
            {setup && (
              <SetupStep
                code={setup}
                onDone={() => {
                  setSetup(null);
                  submit();
                }}
              />
            )}
            <button class="btn primary big" disabled={busy || invalid || crossInvalid || items.length === 0} onClick={submit}>
              {busy ? <Spinner /> : null}
              {busy ? L.listing : chosen.length ? L.listOnN(chosen.length + 1) : L.listFor}
            </button>
          </div>
        </>
      )}
    </>
  );
}
