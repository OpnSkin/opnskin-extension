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
import { useCached, invalidate, TTL } from './cache';
import { formatPrice } from '../core/format';
import { IconSteam, IconCheck } from './icons';
import { connectedMarkets, MARKET_LABEL, takesGame, type Market } from '../markets/keys';
import { displayIsUsd, displaySymbol, displayToUsdCents, usd as fmtUsd, usdCentsToDisplayInput, usdInDisplay, useUsdRate } from './usd';
import { crossList, crossSummary, floorCents, getCrossPrefs, getCrossRecords, marketsOf, priceFor, setCrossPrefs, type CrossResult, type ElsewhereItem } from '../markets/crosslist';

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
  onListed,
}: {
  items: NewListing[];
  invalid: boolean;
  chips: Chip[];
  /** Live pricing switch, on the Sell screen only. */
  live?: { value: boolean; set: (v: boolean) => void };
  /** `note`: what happened on the other marketplaces (cross-listing), for the toast. */
  onListed: (created: number, listedIds: string[], note?: ListedNote) => void;
}) {
  const fee = useFeePreview();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [setup, setSetup] = useState<SetupCode | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Cross-listing: the other marketplaces the seller connected (Settings).
  const [connected, setConnected] = useState<Market[]>([]);
  // Only the sites that take every selected item's game.
  const markets = useMemo(() => connected.filter((m) => items.every((i) => takesGame(m, i.game))), [connected, items]);
  const [also, setAlso] = useState<Set<Market>>(new Set());
  // Markup over the OpnSkin price, per site: 0 % at the least, OpnSkin is never the dearer.
  const [markups, setMarkups] = useState<Partial<Record<Market, number>>>({});
  // With one item, the price there in USD, shown next to its markup.
  const [usd, setUsd] = useState<Partial<Record<Market, number>>>({});
  // With one item, a price typed in USD per site (overrides the markup), and the OpnSkin floor.
  const [typed, setTyped] = useState<Partial<Record<Market, string>>>({});
  const [floor, setFloor] = useState<number | null>(null);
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
    }).catch(() => {});
  }, [open]);

  const toggleAlso = (m: Market) => {
    const next = new Set(also);
    if (next.has(m)) next.delete(m);
    else next.add(m);
    setAlso(next);
    setCrossPrefs({ markets: [...next], markups }).catch(() => {});
  };

  const setMarkupFor = (m: Market, pct: number) => {
    setTyped((t) => ({ ...t, [m]: undefined }));
    const next = { ...markups, [m]: Math.min(200, Math.max(0, Math.round(pct * 10) / 10)) };
    setMarkups(next);
    setCrossPrefs({ markets: [...also], markups: next }).catch(() => {});
  };

  useEffect(() => {
    if (items.length !== 1) {
      setUsd({});
      setFloor(null);
      return;
    }
    let live = true;
    floorCents(items[0].price).then((f) => live && setFloor(f));
    Promise.all(markets.map(async (m) => [m, await priceFor(items[0].price, markups[m] ?? 0)] as const)).then((pairs) => {
      if (live) setUsd(Object.fromEntries(pairs.filter(([, c]) => c !== null).map(([m, c]) => [m, c as number])));
    });
    return () => {
      live = false;
    };
  }, [items, markets, markups]);

  // Typed in the display currency, sent in USD.
  const typedCents = (m: Market): number | null => {
    const v = typed[m];
    if (v === undefined || items.length !== 1) return null;
    return displayToUsdCents(v, usdRate) ?? NaN;
  };
  // A typed price under the OpnSkin price (or not a price) blocks the listing.
  const crossInvalid = markets.some((m) => {
    if (!also.has(m) || items.every((i) => already[i.itemId]?.includes(m))) return false;
    const c = typedCents(m);
    return c !== null && (Number.isNaN(c) || (floor !== null && c < floor));
  });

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
      const chosen = markets.filter((m) => also.has(m) && items.some((i) => !already[i.itemId]?.includes(m)));
      let note: ListedNote | undefined;
      if (chosen.length && ok.length) {
        // Listed on OpnSkin: now on the other sites, at the same price in USD (plus the markup).
        const listedItems = items.filter((i) => ok.includes(i.itemId));
        const results: CrossResult[] = [];
        for (const m of chosen) {
          // Already on sale there: left as it is (taken in just below), never listed twice.
          const toList = listedItems.filter((i) => !already[i.itemId]?.includes(m));
          if (!toList.length) continue;
          const exact = typedCents(m);
          results.push(...(await crossList(toList, [m], markups, exact && !Number.isNaN(exact) ? exact : undefined)));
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
            <h3>{L.sellN(items.length)}</h3>
            <div class="chips">
              {chips.map((c) => (
                <button class={`chip ${c.on ? 'on' : ''}`} onClick={c.onClick}>{c.label}</button>
              ))}
            </div>
            <div>
              <div class="kv"><span>{L.totalPrice}</span><b class="num">{formatPrice(total)}</b></div>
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
              <div class="kv"><span>{L.youGet}</span><b class="num ok">{formatPrice(net)}</b></div>
              {connected.length > markets.length && <p class="hint">{L.mkCs2Only(connected.filter((m) => !markets.includes(m)).map((m) => MARKET_LABEL[m]))}</p>}
              {markets.length > 0 && (
                <div class="kv also">
                  <span>{L.mkAlso}</span>
                  <span class="chips">
                    {markets.map((m) => {
                      const n = items.filter((i) => already[i.itemId]?.includes(m)).length;
                      const all = n > 0 && n === items.length;
                      return (
                        <button class={`chip ${also.has(m) && !all ? 'on' : ''}`} disabled={all} onClick={() => toggleAlso(m)} title={all ? L.mkAlreadyAll(MARKET_LABEL[m]) : undefined}>
                          <MarketMark m={m} />{MARKET_LABEL[m]}{all ? ` · ${L.mkAlreadyShort}` : ''}
                        </button>
                      );
                    })}
                  </span>
                </div>
              )}
              {markets.map((m) => {
                const n = items.filter((i) => already[i.itemId]?.includes(m)).length;
                return n > 0 && n < items.length && also.has(m) ? <p class="hint">{L.mkAlreadySome(MARKET_LABEL[m], n)}</p> : null;
              })}
              {markets.filter((m) => also.has(m) && items.some((i) => !already[i.itemId]?.includes(m))).map((m) => {
                const pct = markups[m] ?? 0;
                const one = items.length === 1;
                const cents = typedCents(m);
                const low = cents !== null && (Number.isNaN(cents) || (floor !== null && cents < floor));
                return (
                  <div class="xrow">
                    <span class="xrow-t">{L.mkPriceOn(MARKET_LABEL[m])}</span>
                    <span class="chips">
                      {[0, 5, 10].map((p) => (
                        <button class={`chip ${typed[m] === undefined && pct === p ? 'on' : ''}`} onClick={() => setMarkupFor(m, p)}>
                          {p ? `+${p} %` : L.mkSamePrice}
                        </button>
                      ))}
                    </span>
                    {one ? (
                      <label class={`xin ${low ? 'bad' : ''}`}>
                        {displaySymbol()}
                        <input
                          inputMode="decimal"
                          value={typed[m] ?? (usd[m] != null ? usdCentsToDisplayInput(usd[m]!, usdRate) : '')}
                          onInput={(e) => setTyped({ ...typed, [m]: (e.target as HTMLInputElement).value })}
                          aria-label={L.mkPriceOn(MARKET_LABEL[m])}
                        />
                      </label>
                    ) : (
                      <label class="xin">
                        +
                        <input
                          inputMode="decimal"
                          value={String(pct)}
                          onInput={(e) => {
                            const n = Number((e.target as HTMLInputElement).value.replace(',', '.'));
                            if (Number.isFinite(n)) setMarkupFor(m, n);
                          }}
                          aria-label={L.mkMarkup}
                        />
                        %
                      </label>
                    )}
                    {one && !displayIsUsd() && (() => {
                      const c = cents ?? usd[m] ?? null;
                      return c != null && Number.isFinite(c) && c > 0 ? <span class="xeq">= {fmtUsd(c)} {L.mkThere(MARKET_LABEL[m])}</span> : null;
                    })()}
                    {one && low && floor !== null && (
                      <span class="xmin err">{L.mkMin(usdInDisplay(floor, usdRate) ?? fmtUsd(floor))}</span>
                    )}
                  </div>
                );
              })}
              {markets.some((m) => also.has(m)) && <p class="hint">{L.mkNeverCheaper}</p>}
            </div>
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
              {busy ? L.listing : L.listFor}
            </button>
          </div>
        </>
      )}
    </>
  );
}
