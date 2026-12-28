/** What came into and left the inventory: the rows of the Activity list, and one move explained. */
import { useEffect, useRef, useState } from 'preact/hooks';
import { displaySymbol, formatPrice, getDisplayRate } from '../core/format';
import { knownPrice, moveAmount, worth, type InventoryMove, type MoveKind, type MoveNote } from '../core/moves';
import { MARKET_LABEL } from '../markets/keys';
import { L } from './i18n';
import { MarketMark, Thumb } from './shared';

const KINDS: MoveKind[] = ['gift', 'loan', 'own'];
const signed = (eur: number) => `${eur < 0 ? '−' : '+'}${formatPrice(Math.abs(eur))}`;
/** "AWP | Asiimov (Field-Tested)" without its wear, for tight places. */
const short = (name: string) => name.replace(/^★ /, '').replace(/ \([^)]*\)$/, '');
const dateFormat = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(chrome.i18n.getUILanguage(), o);

/** The side a move is named after: what was sold, bought, given or opened. */
const mainSide = (m: InventoryMove) => (m.type === 'buy' || !m.out.count ? m.in : m.out);

function sideName(side: InventoryMove['out'], shorten = false): string {
  const first = side.items[0];
  if (!first) return '';
  const name = shorten || side.count > first.count ? short(first.name) : first.name;
  const rest = side.count - first.count;
  return `${first.count > 1 ? `${first.count} × ` : ''}${name}${rest > 0 ? ` ${L.mvOthers(rest)}` : ''}`;
}

export const moveName = (m: InventoryMove) => sideName(mainSide(m));

function Amount({ move }: { move: InventoryMove }) {
  const a = moveAmount(move);
  if (!a) return <span class="num off">—</span>;
  return <span class="num">{a.estimate && <span class="est">≈ </span>}{signed(a.eur)}</span>;
}

/** Where it happened, or what it is taken for. */
function Reason({ move: m }: { move: InventoryMove }) {
  if (m.note?.kind) return <>{L.mvKind[m.note.kind]}</>;
  if (m.type === 'trade') return <span class="cut">{L.mvTradedFor(sideName(m.in, true))}</span>;
  if (m.type === 'opened') return <>{L.mvOpened}</>;
  if (m.type === 'reversed') return <>{L.mvReversed}</>;
  const site = m.opnskin !== null ? 'opnskin' : m.market?.id;
  if (site) {
    const name = site === 'opnskin' ? 'OpnSkin' : MARKET_LABEL[site];
    return <span><MarketMark m={site} />{m.type === 'sale' ? L.mvSoldOn(name) : L.mvBoughtOn(name)}</span>;
  }
  if (m.note?.amountCents != null) return <>{m.type === 'sale' ? L.mvSold : L.mvBought}</>;
  return <>{m.type === 'sale' ? L.mvSaleGuess : L.mvBuyGuess}</>;
}

export function MoveRow({ move, seen, onOpen }: { move: InventoryMove; seen: boolean; onOpen: () => void }) {
  // Back from its detail: the list picks up where it was left.
  const row = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (seen) row.current?.scrollIntoView({ block: 'center' });
  }, []);
  return (
    <button ref={row} class={`ev ${seen ? 'seen' : ''}`} onClick={onOpen}>
      {move.type === 'trade' ? (
        <span class="pair"><Thumb src={move.out.items[0]?.image} /><Thumb src={move.in.items[0]?.image} /></span>
      ) : (
        <Thumb src={mainSide(move).items[0]?.image} />
      )}
      <span class="ev-main">
        <span class="ev-t">{moveName(move)}</span>
        <span class="ev-s"><Reason move={move} /></span>
      </span>
      <span class="ev-r"><Amount move={move} /><small>{dateFormat({ day: 'numeric', month: 'short' }).format(move.at)}</small></span>
    </button>
  );
}

/** An amount typed in the display currency, handed back in EUR cents. */
function AmountField({ eur, actions, onSave }: { eur: number | null; actions: Array<{ label: string; sign: 1 | -1; primary?: boolean }>; onSave: (cents: number) => void }) {
  const [text, setText] = useState(eur === null ? '' : (Math.abs(eur) * getDisplayRate()).toFixed(2));
  const [bad, setBad] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.select(), []);
  const save = (sign: 1 | -1) => {
    const n = Number(text.replace(/\s/g, '').replace(',', '.'));
    if (!text.trim() || !Number.isFinite(n) || n < 0 || n > 1_000_000) return setBad(true);
    onSave(sign * Math.round((n / getDisplayRate()) * 100));
  };
  return (
    <span class="mv-edit">
      <label class={`price-in ${bad ? 'bad' : ''}`}>
        <input
          ref={input}
          inputMode="decimal"
          aria-label={L.mvAmount}
          value={text}
          onInput={(e) => { setText(e.currentTarget.value); setBad(false); }}
          onKeyDown={(e) => e.key === 'Enter' && actions.length === 1 && save(actions[0].sign)}
        />
        <span>{displaySymbol()}</span>
      </label>
      {actions.map((a) => <button class={`mini ${a.primary ? 'primary' : ''}`} onClick={() => save(a.sign)}>{a.label}</button>)}
    </span>
  );
}

function Side({ title, side }: { title: string; side: InventoryMove['out'] }) {
  const rest = side.count - side.items.reduce((s, i) => s + i.count, 0);
  return (
    <div>
      <h3>{title}</h3>
      {side.items.map((i) => (
        <div class="mv-item" title={i.name}>
          <Thumb src={i.image} />
          <span><b>{i.count > 1 ? `${i.count} × ` : ''}{short(i.name)}</b><span class="num">≈ {formatPrice(i.price * i.count)}</span></span>
        </div>
      ))}
      {rest > 0 && <p class="hint">{L.mvOthers(rest)}</p>}
    </div>
  );
}

function title(m: InventoryMove): string {
  if (m.note?.kind) return L.mvKind[m.note.kind];
  if (m.type === 'trade') return L.mvTrade;
  if (m.type === 'opened') return L.mvOpened;
  if (m.type === 'reversed') return L.mvReversed;
  const known = knownPrice(m) !== null || !!m.market;
  return m.type === 'sale' ? (known ? L.mvSold : L.mvSaleGuess) : known ? L.mvBought : L.mvBuyGuess;
}

/** One move: what went each way, the amount, and what the user knows better than the market's price. */
export function MoveDetail({ move: m, onNote, onClose }: { move: InventoryMove; onNote: (note: MoveNote) => Promise<boolean>; onClose: () => void }) {
  const [editing, setEditing] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const note = m.note ?? { kind: null, amountCents: null };
  const save = async (next: MoveNote) => {
    setEditing(false);
    setSaid(null);
    setSaid((await onNote(next)) ? L.mvSaved : L.mvNotSaved);
  };
  const sale = m.type === 'sale';
  const side = mainSide(m);
  const typed = note.amountCents;
  // A price the site gave is the price: nothing to correct.
  const settled = m.opnskin ?? m.market?.price ?? null;
  const site = m.opnskin !== null ? 'OpnSkin' : m.market ? MARKET_LABEL[m.market.id] : '';
  return (
    <>
      <header class="gone-h">
        <span>
          <b>{title(m)}</b>
          <small>{dateFormat({ day: 'numeric', month: 'long', ...(m.exact ? { hour: '2-digit', minute: '2-digit' } : {}) }).format(m.at)}</small>
        </span>
        <Amount move={m} />
        <button class="mini" onClick={onClose}>{L.goneClose}</button>
      </header>
      <div class="scroll">
        {m.type === 'trade' || m.type === 'opened' || m.type === 'reversed' ? (
          <div class="mv-sides">
            {m.out.count > 0 && <Side title={m.type === 'opened' ? L.mvOpenedItem : L.mvGave} side={m.out} />}
            {m.in.count > 0 && <Side title={L.mvGot} side={m.in} />}
          </div>
        ) : (
          side.items.map((i) => (
            <div class="ev">
              <Thumb src={i.image} />
              <span class="ev-main">
                <span class="ev-t">{i.count > 1 ? `${i.count} × ` : ''}{i.name}</span>
                {(settled !== null || m.market) && <span class="ev-s"><Reason move={m} /></span>}
              </span>
              {side.count > 1 && <span class="ev-r"><span class="num">≈ {formatPrice(i.price * i.count)}</span></span>}
            </div>
          ))
        )}
        {m.type === 'trade' && (
          <>
            <div class="mv-line"><span>{L.mvGap}</span><b class="num">≈ {signed(worth(m))}</b></div>
            <div class="mv-line">
              <span>{L.mvCash}</span>
              {editing ? (
                <AmountField eur={typed === null ? null : typed / 100} actions={[{ label: L.mvCashGot, sign: 1 }, { label: L.mvCashGave, sign: -1 }]} onSave={(c) => save({ ...note, amountCents: c || null })} />
              ) : typed !== null ? (
                <span class="mv-edit"><b class="num">{typed > 0 ? L.mvCashGot : L.mvCashGave} {formatPrice(Math.abs(typed) / 100)}</b><button class="mini ghost" onClick={() => setEditing(true)}>{L.mvChange}</button></span>
              ) : (
                <button class="mini" onClick={() => setEditing(true)}>{L.mvAdd}</button>
              )}
            </div>
            {typed !== null && <div class="mv-line"><span>{L.mvResult}</span><b class="num">≈ {signed(worth(m) + typed / 100)}</b></div>}
          </>
        )}
        {(sale || m.type === 'buy') && (settled !== null ? (
          <div class="mv-line"><span>{L.mvSitePrice(site)}</span><b class="num">{formatPrice(settled)}</b></div>
        ) : (
          <>
            <div class="mv-line"><span>{L.mvMarketThen}</span><b class="num">≈ {formatPrice(side.value)}</b></div>
            {!note.kind && (
              <div class="mv-line">
                <span>{sale ? L.mvReceived : L.mvPaid}</span>
                {editing ? (
                  <AmountField eur={typed === null ? side.value : typed / 100} actions={[{ label: L.mvSave, sign: 1, primary: true }]} onSave={(c) => save({ ...note, amountCents: c })} />
                ) : typed !== null ? (
                  <span class="mv-edit"><b class="num">{formatPrice(typed / 100)}</b><button class="mini ghost" onClick={() => setEditing(true)}>{L.mvChange}</button></span>
                ) : (
                  <button class="mini" onClick={() => setEditing(true)}>{L.mvTell}</button>
                )}
              </div>
            )}
            {!m.market && (
              <div class="mv-why">
                <p class="hint">{note.kind ? L.mvNotCounted : sale ? L.mvNotSale : L.mvNotBuy}</p>
                <div class="chips-row">
                  {note.kind
                    ? <button class="mini" onClick={() => save({ ...note, kind: null })}>{sale ? L.mvBackSale : L.mvBackBuy}</button>
                    : KINDS.map((k) => <button class="chip" onClick={() => save({ ...note, kind: k })}>{L.mvKind[k]}</button>)}
                </div>
              </div>
            )}
          </>
        ))}
        {said && <p class="hint" role="status">{said}</p>}
      </div>
    </>
  );
}
