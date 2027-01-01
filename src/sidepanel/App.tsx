import { useCallback, useEffect, useState } from 'preact/hooks';
import type { PopupState } from '../core/companion-handler';
import type { CompanionSettings } from '../core/settings';
import { sendCompanion } from '../core/messages';
import { pingExtension } from '../api/opnskin-client';
import { setDisplayCurrency } from '../core/format';
import { L } from './i18n';
import { useRuntimeEvent, Spinner, type GameKey } from './shared';
import { Login } from './Login';
import { Home, type HomeTarget } from './Home';
import { Sell } from './Sell';
import { Listings } from './Listings';
import { Picks } from './Picks';
import { Settings } from './Settings';
import { Trades } from './Trades';
import { IconGear, IconUser, IconWallet } from './icons';
import { getWalletOverview, type WalletOverview } from '../api/opnskin-client';
import { cached, peek, useCached, invalidateAll, TTL } from './cache';
import { formatPrice } from '../core/format';

/**
 * Layout "Wallet" (D in design/extension-panel-lab): the home screen is the
 * account, its value and four round actions over an activity sheet; selling,
 * import, listings and settings open as screens with a back arrow.
 */
type View = 'home' | HomeTarget | 'settings';

function Brand() {
  return (
    <span class="brand">
      <img src="../icons/icon48.png" alt="" />
      <span>Opn<b>Skin</b></span>
    </span>
  );
}

const HIDE_KEY = 'opnskin_hide_balance';

/**
 * The OpnSkin balance, display only: no deposit, no withdrawal from the panel.
 * One tap hides it (streams, screen sharing), remembered in this browser.
 */
function Balance() {
  const { data: w } = useCached<WalletOverview>('wallet', TTL.wallet, getWalletOverview, true);
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(HIDE_KEY) === '1';
    } catch {
      return false;
    }
  });
  if (!w || typeof w.cashBalance !== 'number') return null;
  const toggle = () => {
    setHidden((h) => {
      try {
        localStorage.setItem(HIDE_KEY, h ? '0' : '1');
      } catch {
        /* not remembered */
      }
      return !h;
    });
  };
  const detail = [
    `${L.balanceTitle} ${formatPrice(w.cashBalance)}`,
    typeof w.withdrawableBalance === 'number' ? `${L.balanceWithdrawable} ${formatPrice(w.withdrawableBalance)}` : null,
    w.escrowBalance ? `${L.balanceProtected} ${formatPrice(w.escrowBalance)}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <button class="bal-chip" onClick={toggle} title={hidden ? L.balanceShow : detail} aria-label={hidden ? L.balanceShow : L.balanceHide}>
      <IconWallet size={15} />
      <span class="num">{hidden ? '•••' : formatPrice(w.cashBalance)}</span>
    </button>
  );
}

function TopBar({ state, onSettings }: { state: PopupState; onSettings: () => void }) {
  return (
    <header class="top">
      <span class="acc" title={state.user?.name ?? ''}>
        {state.user?.avatar ? <img src={state.user.avatar} alt="" /> : <span class="ph"><IconUser size={15} /></span>}
        <span class="name">{state.user?.name ?? 'OpnSkin'}</span>
        <span class="dot" aria-hidden="true" />
      </span>
      <span class="top-icons">
        <Balance />
        <button class="icon-btn" aria-label={L.settings} onClick={onSettings}>
          <IconGear size={18} />
        </button>
      </span>
    </header>
  );
}

export function App() {
  const [state, setState] = useState<PopupState | null>(() => peek<PopupState>('state') ?? null);
  const [error, setError] = useState(false);
  const [view, setView] = useState<View>('home');
  const [sellGame, setSellGame] = useState<GameKey>('cs2');
  const [preselect, setPreselect] = useState<string | Record<string, string> | null>(null);

  // force: after something changed (sign-in, a listing, a trade). Otherwise the
  // cached state is reused for TTL.state: coming back to the wallet costs nothing.
  const load = useCallback((force = false) => {
    cached<PopupState>('state', TTL.state, () => sendCompanion<PopupState>({ type: 'CP_GET_POPUP_STATE' }), { force, persist: true })
      .then((s) => {
        if (!s || !('authed' in s)) return setError(true);
        setDisplayCurrency(s.currency.currency, s.currency.rate);
        setState(s);
        setError(false);
      })
      .catch(() => setError(true));
  }, []);

  useEffect(() => {
    if (state) setDisplayCurrency(state.currency.currency, state.currency.rate);
    load();
  }, []);
  // Signed in: tell OpnSkin this account uses the extension (once per opening).
  const authed = !!state?.authed;
  useEffect(() => {
    if (authed) pingExtension(chrome.runtime.getManifest().version).catch(() => {});
  }, [authed]);
  useRuntimeEvent(['SP_LISTINGS_CHANGED', 'SP_VALUE_CHANGED'], () => load(true));
  // Signed in, or the Steam account changed: nothing cached is this account's.
  useRuntimeEvent(['SP_AUTH_CHANGED'], () => {
    invalidateAll();
    setView('home');
    load(true);
  });

  // The panel stays open across tabs: refresh when the user comes back to it.
  useEffect(() => {
    const onFocus = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onFocus);
    return () => document.removeEventListener('visibilitychange', onFocus);
  }, []);

  const updateSettings = async (patch: Partial<CompanionSettings>) => {
    if (!state) return;
    setState({ ...state, settings: { ...state.settings, ...patch } });
    await sendCompanion({ type: 'CP_SET_SETTINGS', patch }).catch(() => {});
    load(true);
  };

  const home = () => {
    setView('home');
    setPreselect(null);
    load();
  };

  if (error || !state) {
    return (
      <div class="app">
        <header class="top"><Brand /></header>
        <div class="center">
          {error ? (
            <>
              <p class="empty">{L.error}</p>
              <button class="btn" onClick={() => load(true)}>{L.retry}</button>
            </>
          ) : (
            <Spinner />
          )}
        </div>
      </div>
    );
  }

  if (!state.authed) {
    return (
      <div class="app">
        <header class="top"><Brand /></header>
        <Login steamId={state.steam.steamId} />
      </div>
    );
  }

  return (
    <div class="app">
      {view === 'home' && (
        <>
          <TopBar state={state} onSettings={() => setView('settings')} />
          <Home
            state={state}
            go={(target, game, id) => {
              setSellGame(game);
              setPreselect(id ?? null);
              setView(target);
            }}
          />
        </>
      )}
      {view === 'sell' && <Sell onBack={home} onConnect={() => setView('settings')} onListed={() => load(true)} preselect={preselect} initialGame={sellGame} />}
      {view === 'picks' && (
        <Picks
          onBack={home}
          onSell={(prices) => {
            setSellGame('cs2'); // the picks are CS2's
            setPreselect(prices);
            setView('sell');
          }}
        />
      )}
      {view === 'listings' && <Listings settings={state.settings} onSettings={updateSettings} onBack={home} monthSales={state.monthSales} />}
      {view === 'trades' && <Trades onBack={home} />}
      {view === 'settings' && <Settings settings={state.settings} onChange={updateSettings} onBack={home} user={state.user} onUserChanged={() => load(true)} />}
    </div>
  );
}
