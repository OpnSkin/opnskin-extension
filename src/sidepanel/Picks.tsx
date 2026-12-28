/**
 * "What to sell first": the items of the user's synced inventory most worth
 * listing on OpnSkin now, with the reason and a suggested price, and one tap
 * to take the selection to the Sell screen.
 *
 * Every signal comes from data OpnSkin already has, nothing is read on another
 * marketplace:
 *   - a standing buy order that would take this exact item (/api/buy-orders/best):
 *     listing at that price sells at once (a new listing is matched against
 *     standing orders);
 *   - no listing of it on OpnSkin, or the cheapest one well above the market:
 *     room to sell at or above market (price cache `o`);
 *   - its price rising over 24 h (`d`), and how fast it sells on Steam (`v`);
 *   - its value itself.
 */

import { useEffect, useMemo, useState } from 'preact/hooks';
import { L } from './i18n';
import { SubHeader, Thumb, Spinner } from './shared';
import { useFeePreview } from './Lister';
import { getSellInventory, getMyListings, getBestBid, referencePrice, type SellItem } from '../api/opnskin-client';
import { sendCompanion, type PriceMap } from '../core/messages';
import { formatPrice } from '../core/format';
import { IconCheck, IconTag } from './icons';
import { cached, useCached, TTL } from './cache';

type Reason = { kind: 'bid' | 'alone' | 'room' | 'up' | 'fast' | 'value'; text: string; weight: number };

interface Pick {
  item: SellItem;
  ref: number;
  price: number;
  reasons: Reason[];
  score: number;
}

const BID_LOOKUPS = 12;
const PRICE_LOOKUPS = 80;
const SHOWN = 12;

async function buildPicks(): Promise<Pick[]> {
  const [inv, mine] = await Promise.all([
    cached('inventory:730', TTL.inventory, () => getSellInventory('730'), { persist: true }),
    cached('listings', TTL.listings, getMyListings).catch(() => []),
  ]);
  const listed = new Set(mine.map((m) => m.itemId));
  const candidates = inv.items
    .filter((i) => !listed.has(i.id) && referencePrice(i))
    .sort((a, b) => (referencePrice(b) ?? 0) - (referencePrice(a) ?? 0));
  if (candidates.length === 0) return [];

  const top = candidates.slice(0, PRICE_LOOKUPS);
  const [prices, bids] = await Promise.all([
    sendCompanion<PriceMap>({ type: 'CP_GET_PRICES', appId: 730, names: [...new Set(top.map((i) => i.name))] }).catch(() => ({}) as PriceMap),
    Promise.all(top.slice(0, BID_LOOKUPS).map((i) => getBestBid('cs2', i.name, i.float ?? null).catch(() => null))),
  ]);

  const maxRef = referencePrice(top[0]) ?? 1;
  return top
    .map((item, idx): Pick => {
      const ref = referencePrice(item)!;
      const e = prices[item.name] ?? null;
      const bid = idx < BID_LOOKUPS ? bids[idx] : null;
      const reasons: Reason[] = [];
      let price = ref;
      if (bid && bid.price >= ref * 0.9) {
        reasons.push({ kind: 'bid', text: L.pickBid(formatPrice(bid.price)), weight: 3 });
        price = bid.price;
      }
      if (e && e.o == null) reasons.push({ kind: 'alone', text: L.pickAlone, weight: 1.6 });
      else if (e?.o && e.o > ref * 1.05) {
        reasons.push({ kind: 'room', text: L.pickRoom(formatPrice(e.o)), weight: 1.4 });
        if (!bid) price = Math.min(e.o - 0.01, ref * 1.1);
      }
      if (e?.d != null && e.d >= 0.03) reasons.push({ kind: 'up', text: L.pickUp(`+${(e.d * 100).toLocaleString(chrome.i18n.getUILanguage(), { maximumFractionDigits: 1 })} %`), weight: 1.3 });
      if (e?.v != null && e.v >= 100) reasons.push({ kind: 'fast', text: L.pickFast(e.v), weight: 1.2 });
      if (reasons.length === 0 && ref >= maxRef * 0.5) reasons.push({ kind: 'value', text: L.pickValue, weight: 1.1 });
      const score = price * (1 + reasons.reduce((s, r) => s + (r.weight - 1), 0));
      return { item, ref, price: Math.max(0.01, Math.round(price * 100) / 100), reasons, score };
    })
    .filter((p) => p.reasons.length > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, SHOWN);
}

export function Picks({ onBack, onSell }: { onBack: () => void; onSell: (prices: Record<string, string>) => void }) {
  // Up to 12 buy-order lookups and a price batch: computed once per 10 minutes.
  const { data, error } = useCached('picks', TTL.picks, buildPicks);
  const picks = data ?? (error ? [] : null);
  const [chosen, setChosen] = useState<Set<string> | null>(null);
  const fee = useFeePreview();

  // The top three come pre-selected: one tap from here to the recap.
  useEffect(() => {
    if (data && chosen === null) setChosen(new Set(data.slice(0, 3).map((x) => x.item.id)));
  }, [data]);

  const rate = fee?.freeWindow?.feeFree ? 0 : fee?.currentFeeRate ?? 2;
  const sel = useMemo(() => (picks ?? []).filter((p) => chosen?.has(p.item.id)), [picks, chosen]);
  const total = sel.reduce((s, p) => s + p.price, 0);

  const toggle = (id: string) =>
    setChosen((prev) => {
      const next = new Set(prev ?? []);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <>
      <SubHeader title={L.tabPicks} onBack={onBack} />
      <div class="scroll">
        <div class="view">
          <p class="sub">{L.picksSub}</p>
          {picks === null ? (
            <div class="center" style={{ padding: '40px 0' }}><Spinner /><span class="hint">{L.picksLoading}</span></div>
          ) : picks.length === 0 ? (
            <div class="empty">{L.picksEmpty}</div>
          ) : (
            <>
              <div class="tiles">
                <div class="tile relief">
                  <div class="k">{L.picksPotential}</div>
                  <div class="v num">{formatPrice(picks.reduce((s, p) => s + p.price, 0))}</div>
                  <div class="s">{L.picksCount(picks.length)}</div>
                </div>
                <div class="tile relief">
                  <div class="k">{L.youGet}</div>
                  <div class="v num">{formatPrice(total * (1 - rate / 100))}</div>
                  <div class="s">{L.selected(sel.length)}</div>
                </div>
              </div>
              <div class="feed">
                {picks.map((p) => {
                  const on = !!chosen?.has(p.item.id);
                  return (
                    <button class="ev" onClick={() => toggle(p.item.id)}>
                      <span class="check" aria-pressed={on}>{on && <IconCheck size={12} />}</span>
                      <Thumb src={p.item.icon} rarity={p.item.rarityCode} />
                      <span class="ev-main">
                        <span class="ev-t">{p.item.name}</span>
                        <span class="ev-s reasons">
                          {p.reasons.slice(0, 2).map((r) => (
                            <span class={`pill ${r.kind === 'bid' ? 'blue' : ''}`}>{r.text}</span>
                          ))}
                        </span>
                      </span>
                      <span class="ev-r">
                        <span class="num">{formatPrice(p.price)}</span>
                        {Math.abs(p.price - p.ref) > 0.01 && <small class="num">{L.market} {formatPrice(p.ref)}</small>}
                      </span>
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>
      {sel.length > 0 && (
        <div class="cont on">
          <span class="stack-mini">{sel.slice(0, 3).map((p) => <Thumb src={p.item.icon} rarity={p.item.rarityCode} />)}</span>
          <span class="info">
            <b class="num">{formatPrice(total)}</b>
            <span>{L.selected(sel.length)}</span>
          </span>
          <button class="btn primary" onClick={() => onSell(Object.fromEntries(sel.map((p) => [p.item.id, p.price.toFixed(2)])))}>
            <IconTag size={16} /> {L.tabSell}
          </button>
        </div>
      )}
    </>
  );
}
