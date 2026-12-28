/**
 * Follow and move every trade from the panel: accept a sale, open the Steam
 * trade pre-filled to send it, open the offer to accept it, and watch the
 * protection run down to the payout. Same routes and same Steam URLs as the
 * site's trade cards (TransactionCard / TradeGroupCard).
 *
 * Sales made on the other sites sit in the same list, each trade with the
 * logo of the site it is on. Those are followed here and moved on their site.
 */

import { errorMessage } from '../utils/errors';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { L } from './i18n';
import { MarketMark, SubHeader, Thumb, Spinner, openTab, site, useRuntimeEvent } from './shared';
import { getTransactions, answerSale, sendTradeUrl, acceptTradeUrl } from '../api/opnskin-client';
import type { OpnskinTransaction } from '../utils/types';
import { formatPrice } from '../core/format';
import { IconExternal } from './icons';
import { invalidate } from './cache';
import { usd, usdInDisplay, useUsdRate } from './usd';
import { MARKET_LABEL } from '../markets/keys';
import { VENUE_PAGE } from '../markets/crosslist';
import type { MarketSale } from '../markets/adapter';
import { tradeLinkWith } from '../markets/trade-link';
import type { MarketSales } from '../markets/open-sales';

const ACTIVE = new Set(['PENDING', 'ACCEPTED', 'TRADE_SENT', 'IN_ESCROW', 'PENDING_VERIFICATION']);

/** 0 paid · 1 accepted · 2 sent · 3 protected · 4 paid out */
function stepOf(status: string): number {
  switch (status) {
    case 'PENDING':
      return 0;
    case 'ACCEPTED':
      return 1;
    case 'TRADE_SENT':
      return 2;
    case 'IN_ESCROW':
    case 'PENDING_VERIFICATION':
      return 3;
    case 'COMPLETED':
      return 4;
    default:
      return 0;
  }
}

interface Group {
  key: string;
  lead: OpnskinTransaction;
  txs: OpnskinTransaction[];
}

function groupTrades(all: OpnskinTransaction[]): Group[] {
  const map = new Map<string, OpnskinTransaction[]>();
  for (const tx of all) {
    const key = tx.tradeGroupId ?? tx.id;
    map.set(key, [...(map.get(key) ?? []), tx]);
  }
  // A bundle is as far as its least advanced item.
  return [...map.entries()].map(([key, txs]) => {
    const lead = [...txs].sort((a, b) => stepOf(a.status) - stepOf(b.status))[0];
    return { key, lead, txs };
  });
}

const fmtTime = (iso: string) =>
  new Date(iso).toLocaleString(chrome.i18n.getUILanguage(), { weekday: 'short', hour: '2-digit', minute: '2-digit' });
const fmtDay = (iso: string) => new Date(iso).toLocaleDateString(chrome.i18n.getUILanguage(), { day: 'numeric', month: 'short' });

function Track({ step }: { step: number }) {
  const labels = [L.stepPaid, L.stepAccepted, L.stepSent, L.stepProtected, L.stepDone];
  return (
    <div class="track">
      {labels.map((l, i) => (
        <div class={i < step ? 'done' : i === step ? 'now' : ''}>
          <i />
          {l}
        </div>
      ))}
    </div>
  );
}

function TradeCard({ g, all, onChanged }: { g: Group; all: OpnskinTransaction[]; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const tx = g.lead;
  const seller = tx.isSeller;
  const step = stepOf(tx.status);
  const total = g.txs.reduce((s, t) => s + (t.offer?.price ?? 0), 0);
  const other = seller ? tx.buyer?.name : tx.seller?.name;

  const answer = async (a: 'accept-handshake' | 'refuse') => {
    setBusy(a);
    setError(null);
    try {
      await answerSale(tx, a);
      invalidate('state');
      onChanged();
    } catch (e) {
      setError(errorMessage(e, L.error));
    } finally {
      setBusy(null);
    }
  };

  let action: any = null;
  if (tx.status === 'PENDING' && seller) {
    action = (
      <div class="t-actions">
        <button class="btn ghost" onClick={() => answer('refuse')} disabled={!!busy}>
          {busy === 'refuse' ? <Spinner /> : L.refuseSale}
        </button>
        <button class="btn primary" onClick={() => answer('accept-handshake')} disabled={!!busy}>
          {busy === 'accept-handshake' ? <Spinner /> : L.acceptSale}
        </button>
      </div>
    );
  } else if (tx.status === 'ACCEPTED' && seller) {
    const url = sendTradeUrl(tx, all);
    action = url ? (
      <button class="btn primary" onClick={() => openTab(url)}>{L.openSend} <IconExternal size={14} /></button>
    ) : (
      <button class="btn" onClick={() => openTab(site('/trades'))}>{L.noTradeLink}</button>
    );
  } else if (tx.status === 'TRADE_SENT' && !seller) {
    action = <button class="btn primary" onClick={() => openTab(acceptTradeUrl(tx))}>{L.openAccept} <IconExternal size={14} /></button>;
  }

  let hint: string | null = null;
  if (tx.status === 'PENDING') hint = seller ? (tx.expiresAt ? L.before(fmtTime(tx.expiresAt)) : null) : L.waitAccept;
  else if (tx.status === 'ACCEPTED' && !seller) hint = L.waitSeller;
  else if (tx.status === 'TRADE_SENT' && seller) hint = L.waitBuyer;
  else if (step === 3) {
    const at = tx.releaseAt ?? tx.escrowUntil;
    hint = at ? L.paidOn(fmtDay(at)) : null;
  }

  return (
    <div class="tcard relief">
      <div class="t-top">
        <span class="t-thumbs">
          {g.txs.slice(0, 3).map((t) => <Thumb src={t.offer?.item?.image} />)}
        </span>
        <span class="ev-main">
          <span class="ev-t"><MarketMark m="opnskin" />{g.txs.length > 1 ? L.bundle(g.txs.length) : tx.offer?.item?.name}</span>
          <span class="ev-s">
            <span class={`pill ${seller ? 'blue' : ''}`}>{seller ? L.sold : L.bought}</span>
            {other ? (seller ? L.toBuyer(other) : L.fromSeller(other)) : ''}
          </span>
        </span>
        <span class="ev-r"><span class="num">{formatPrice(total)}</span></span>
      </div>
      <Track step={step} />
      {hint && <div class="hint">{hint}</div>}
      {error && <div class="err">{error}</div>}
      {action}
    </div>
  );
}

/** A sale on another site: same card, its next step there, or the Steam offer to send. */
function SaleCard({ s, rate }: { s: MarketSale; rate: number | null }) {
  const label = MARKET_LABEL[s.market];
  const mine = s.wait === 'accept' || s.wait === 'send' || s.wait === 'confirm';
  const what =
    s.wait === 'accept' ? L.saleAccept(label)
    : s.wait === 'send' ? (s.sendTo ? L.saleSendHere(label) : L.saleSend(label))
    : s.wait === 'confirm' ? L.saleConfirm
    : s.wait === 'buyer' ? L.waitBuyer
    : s.wait === 'protection' ? (s.until ? L.paidOn(fmtDay(new Date(s.until).toISOString())) : null)
    : L.saleSite(label);
  const deadline = mine && s.until ? L.before(fmtTime(new Date(s.until).toISOString())) : null;
  return (
    <div class="tcard relief">
      <div class="t-top">
        <span class="t-thumbs"><Thumb src={s.image} /></span>
        <span class="ev-main">
          <span class="ev-t"><MarketMark m={s.market} />{s.name ?? L.saleItem(label)}</span>
          <span class="ev-s"><span class="pill blue">{L.sold}</span></span>
        </span>
        <span class="ev-r"><span class="num">{usdInDisplay(s.priceCents, rate) ?? usd(s.priceCents)}</span></span>
      </div>
      <Track step={s.step} />
      {what && <div class="hint">{what}{deadline ? `, ${deadline}` : ''}</div>}
      {s.sendTo ? (
        <button class="btn primary" onClick={() => openTab(s.asset ? tradeLinkWith(s.sendTo!.tradeUrl, s.asset) : s.sendTo!.tradeUrl)}>{L.sendTrade} <IconExternal size={14} /></button>
      ) : (mine || s.wait === 'site') && (
        <button class={`btn ${mine ? 'primary' : ''}`} onClick={() => openTab(VENUE_PAGE[s.market])}>{L.saleOpen(label)} <IconExternal size={14} /></button>
      )}
    </div>
  );
}

/** The other sites are asked less often than OpnSkin: they limit how much a key may call. */
const SALES_REFRESH_MS = 60_000;

export function Trades({ onBack }: { onBack: () => void }) {
  const [all, setAll] = useState<OpnskinTransaction[] | null>(null);
  const [elsewhere, setElsewhere] = useState<MarketSales>({ sales: [], failed: [] });
  const rate = useUsdRate();

  const load = useCallback(() => {
    getTransactions().then(setAll).catch(() => setAll([]));
  }, []);

  useEffect(() => {
    load();
    // The trade moves on Steam while the panel is open: refresh every 30 s,
    // and only while the panel is actually on screen.
    const timer = setInterval(() => document.visibilityState === 'visible' && load(), 30_000);
    return () => clearInterval(timer);
  }, []);
  useRuntimeEvent(['SP_LISTINGS_CHANGED', 'SP_AUTH_CHANGED'], load);

  const loadSales = useCallback(() => {
    chrome.runtime.sendMessage({ type: 'SP_MARKET_SALES' })
      .then((r?: { success?: boolean } & MarketSales) => {
        if (!r?.success) return;
        // A site that did not answer keeps what it last said.
        setElsewhere((old) => ({ failed: r.failed, sales: [...r.sales, ...old.sales.filter((s) => r.failed.includes(s.market))] }));
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    loadSales();
    const timer = setInterval(() => document.visibilityState === 'visible' && loadSales(), SALES_REFRESH_MS);
    return () => clearInterval(timer);
  }, []);
  useRuntimeEvent(['SP_CROSSLIST_CHANGED'], loadSales);

  const groups = groupTrades(all ?? []);
  // One list, whatever the site: the least advanced first.
  const active = [
    ...groups.filter((g) => ACTIVE.has(g.lead.status)).map((g) => ({ step: stepOf(g.lead.status), node: <TradeCard key={g.key} g={g} all={all ?? []} onChanged={load} /> })),
    ...elsewhere.sales.map((s) => ({ step: s.step, node: <SaleCard key={`${s.market}:${s.id}`} s={s} rate={rate} /> })),
  ].sort((a, b) => a.step - b.step);
  const finished = groups
    .filter((g) => g.lead.status === 'COMPLETED')
    .sort((a, b) => b.lead.createdAt.localeCompare(a.lead.createdAt))
    .slice(0, 5);

  return (
    <>
      <SubHeader title={L.tradesTitle} onBack={onBack}>
        <button class="icon-btn" title="opnskin.com" onClick={() => openTab(site('/trades'))}>
          <IconExternal size={16} />
        </button>
      </SubHeader>
      <div class="scroll">
        <div class="view">
          {all === null ? (
            <div class="skeleton">{Array.from({ length: 3 }, () => <div class="sk-row" />)}</div>
          ) : active.length === 0 ? (
            <div class="empty">{L.noTrades}</div>
          ) : (
            active.map((a) => a.node)
          )}
          {elsewhere.failed.map((m) => <div class="hint">{L.salesUnread(MARKET_LABEL[m])}</div>)}
          {finished.length > 0 && (
            <section class="block">
              <header class="block-h"><span class="label">{L.finished}</span></header>
              <div class="feed">
                {finished.map((g) => (
                  <div class="ev">
                    <Thumb src={g.lead.offer?.item?.image} />
                    <span class="ev-main">
                      <span class="ev-t"><MarketMark m="opnskin" />{g.txs.length > 1 ? L.bundle(g.txs.length) : g.lead.offer?.item?.name}</span>
                      <span class="ev-s">{g.lead.isSeller ? L.sold : L.bought}</span>
                    </span>
                    <span class="ev-r">
                      <span class="num">{g.lead.isSeller ? '+' : ''}{formatPrice(g.txs.reduce((s, t) => s + (t.offer?.price ?? 0), 0))}</span>
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
    </>
  );
}
