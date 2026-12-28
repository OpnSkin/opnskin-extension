import type { ComponentChildren } from 'preact';
import { errorMessage } from '../utils/errors';
import { useEffect, useState } from 'preact/hooks';
import type { CompanionSettings } from '../core/settings';
import type { PopupState } from '../core/companion-handler';
import { CURRENCIES } from '../core/format';
import { logout, updateProfile } from '../api/opnskin-client';
import { invalidateAll } from './cache';
import { L } from './i18n';
import { Toggle, SubHeader, Spinner, openTab, site, MarketMark } from './shared';
import { IconUser, IconBolt, IconSteam, IconCheck, IconSync, IconSend, IconExternal } from './icons';
import { getMarketStatus, setMarketKey, MARKET_CLIENT, MARKET_KEY_PAGE, MARKET_LABEL, MARKET_ORIGINS, MARKETS, type Market, type MarketKeys, type MarketStatus } from '../markets/keys';
import { getCrossPrefs, setCrossPrefs } from '../markets/crosslist';
import { marketApi } from '../markets/registry';
import { isDmarketSecret } from '../markets/dmarket-sign';

/**
 * Settings, grouped by what they are about: the account, selling, display,
 * and what the extension draws on Steam (its fine-grained switches folded
 * away until asked for). Each row says what it does under its name.
 */

type Patch = Partial<CompanionSettings>;

function Row({ icon, title, sub, children }: { icon?: ComponentChildren; title: string; sub?: string; children?: ComponentChildren }) {
  return (
    <div class="srow">
      {icon && <span class="srow-i">{icon}</span>}
      <span class="srow-main">
        <span class="srow-t">{title}</span>
        {sub && <span class="srow-s">{sub}</span>}
      </span>
      {children && <span class="srow-c">{children}</span>}
    </div>
  );
}

function Card({ title, children }: { title: string; children: ComponentChildren }) {
  return (
    <section class="scard">
      <div class="scard-h">{title}</div>
      <div class="scard-b relief">{children}</div>
    </section>
  );
}

/** Segmented control for a short list of choices. */
function Seg<T extends string>({ value, options, onChange }: { value: T; options: Array<{ v: T; l: string }>; onChange: (v: T) => void }) {
  return (
    <span class="sseg">
      {options.map((o) => (
        <button class={o.v === value ? 'on' : ''} onClick={() => onChange(o.v)}>{o.l}</button>
      ))}
    </span>
  );
}

/** A switch drawn as a chip: for the many small "show this" options. */
function Chip({ on, label, onChange }: { on: boolean; label: string; onChange: (v: boolean) => void }) {
  return (
    <button class={`tchip ${on ? 'on' : ''}`} role="switch" aria-checked={on} onClick={() => onChange(!on)}>
      <span class="tchip-box">{on && <IconCheck size={11} />}</span>
      {label}
    </button>
  );
}

/** Optional email, saved through the site's profile route (it checks the address and sends the verification). */
function EmailRow({ user, onSaved }: { user: PopupState['user']; onSaved: () => void }) {
  const [editing, setEditing] = useState(!user?.email);
  const [value, setValue] = useState(user?.email ?? '');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) && value.trim() !== (user?.email ?? '');

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await updateProfile({ email: value.trim() });
      setMsg({ ok: true, text: L.emailSent });
      setEditing(false);
      onSaved();
    } catch (e) {
      setMsg({ ok: false, text: errorMessage(e, L.error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="srow col">
      <div class="srow-line">
        <span class="srow-main">
          <span class="srow-t">{L.emailTitle}</span>
          {!editing && user?.email && (
            <span class="srow-s">
              {user.email} <span class={`pill ${user.emailVerified ? 'blue' : ''}`}>{user.emailVerified ? L.emailVerified : L.emailUnverified}</span>
            </span>
          )}
          {!user?.email && !editing && <span class="srow-s">{L.emailNone}</span>}
        </span>
        {!editing && (
          <span class="srow-c">
            <button class="mini" onClick={() => setEditing(true)}>{user?.email ? L.edit : L.add}</button>
          </span>
        )}
      </div>
      {editing && (
        <div class="email-row">
          <input class="field" type="email" value={value} placeholder="email@exemple.com" onInput={(e) => setValue((e.target as HTMLInputElement).value)} />
          <button class="btn primary" disabled={!valid || busy} onClick={save}>{busy ? <Spinner /> : L.save}</button>
        </div>
      )}
      {editing && <span class="srow-s">{L.emailSub}</span>}
      {msg && <span class={msg.ok ? 'srow-s ok' : 'err'}>{msg.text}</span>}
    </div>
  );
}

/**
 * One other marketplace: connect it with the seller's own key (kept in this
 * browser, never sent to OpnSkin), see which account it is, disconnect.
 * The site's host permission is asked on the Save click (browsers only grant
 * one on a user gesture) and given back on Disconnect.
 */
function MarketRow({ market, keys, steamId, onChanged }: { market: Market; keys: MarketStatus; steamId: string | null; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [a, setA] = useState('');
  const [b, setB] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Their API does not say whether their extension is there: the seller does.
  const [clientReady, setClientReady] = useState(false);
  const connected = keys[market];
  const site = MARKET_LABEL[market];
  // DMarket signs with a key pair; the others take a single key.
  const pair = market === 'dmarket';
  const valid = pair ? /^[0-9a-fA-F]{32,}$/.test(a.trim()) && isDmarketSecret(b) : a.trim().length >= 16;

  const save = () => {
    setErr(null);
    // First, on the click itself: the permission prompt needs the gesture.
    chrome.permissions.request({ origins: [MARKET_ORIGINS[market]] }).then(async (granted) => {
      if (!granted) return setErr(L.mkPermission);
      setBusy(true);
      try {
        const key = pair ? { publicKey: a.trim(), secretKey: b.trim() } : { apiKey: a.trim() };
        const acct = await marketApi(market, { [market]: key } as MarketKeys)!.account();
        if (acct.steamId && steamId && acct.steamId !== steamId) throw new Error(L.mkOtherSteam);
        await setMarketKey(market, { ...key, user: acct.name } as MarketKeys[Market]);
        setEditing(false);
        setA('');
        setB('');
        onChanged();
      } catch (e) {
        const code = typeof e === 'object' && e !== null && 'code' in e ? e.code : null;
        setErr(code ? L.mkReason(site, String(code), errorMessage(e)) : errorMessage(e, L.error));
      } finally {
        setBusy(false);
      }
    }).catch(() => setErr(L.mkPermission));
  };

  const disconnect = async () => {
    await setMarketKey(market, null);
    chrome.permissions.remove({ origins: [MARKET_ORIGINS[market]] }).catch(() => {});
    onChanged();
  };

  const client = MARKET_CLIENT[market];
  const clientLink = client && (
    <button class="mk-keylink" onClick={() => openTab(client)}>
      {L.mkGetClient(MARKET_LABEL[market])} <IconExternal size={13} />
    </button>
  );

  return (
    <div class="srow col mk">
      <div class="srow-line">
        <span class="srow-main">
          <span class="srow-t"><MarketMark m={market} />{MARKET_LABEL[market]}</span>
          <span class="srow-s">
            {connected ? (
              <span class="mk-on"><IconCheck size={11} /> {connected.user}</span>
            ) : (
              L.mkNotConnected
            )}
          </span>
        </span>
        <span class="srow-c">
          {connected ? (
            <button class="btn ghost small" onClick={disconnect}>{L.mkDisconnect}</button>
          ) : !editing ? (
            <button class="btn small mk-connect" onClick={() => setEditing(true)}>{L.mkConnect}</button>
          ) : null}
        </span>
      </div>
      {editing && !connected && (
        <div class="mk-form">
          {client ? (
            <ol class="mk-steps">
              <li><span class="srow-s">{L.mkStepClient(site)}</span>{clientLink}</li>
              <li>
                <span class="srow-s">{L.mkStepSignIn(site)}</span>
                <button class="mk-keylink" onClick={() => openTab(MARKET_KEY_PAGE[market])}>{L.mkOpenSite(site)} <IconExternal size={13} /></button>
              </li>
              <li><span class="srow-s">{L.mkHow[market]}</span></li>
            </ol>
          ) : (
            <>
              <span class="srow-s">{L.mkHow[market]}</span>
              <button class="mk-keylink" onClick={() => openTab(MARKET_KEY_PAGE[market])}>
                {L.mkWhere(site)} <IconExternal size={13} />
              </button>
            </>
          )}
          <input class="field" type="password" autocomplete="off" value={a} placeholder={pair ? L.mkPublicKey : L.mkApiKey} onInput={(e) => setA((e.target as HTMLInputElement).value)} />
          {pair && (
            <input class="field" type="password" autocomplete="off" value={b} placeholder={L.mkSecretKey} onInput={(e) => setB((e.target as HTMLInputElement).value)} />
          )}
          {client && (
            <label class="mk-ready">
              <input type="checkbox" checked={clientReady} onChange={(e) => setClientReady((e.target as HTMLInputElement).checked)} />
              <span>{L.mkClientReady(site)}</span>
            </label>
          )}
          <div class="mk-actions">
            <button class="btn ghost small" onClick={() => { setEditing(false); setErr(null); }}>{L.cancel}</button>
            <button class="btn primary small" disabled={!valid || busy || (!!client && !clientReady)} onClick={save}>{busy ? <Spinner /> : L.mkSave}</button>
          </div>
          <span class="srow-s mk-local">{L.mkScope}</span>
        </div>
      )}
      {connected && clientLink}
      {err && <span class="srow-s err">{err}</span>}
    </div>
  );
}

function MarketsCard({ steamId }: { steamId: string | null }) {
  // Connected or not and the account's name: the keys themselves never reach the screen.
  const [keys, setKeys] = useState<MarketStatus>({});
  const anyConnected = MARKETS.some((m) => keys[m]);
  const reload = () => getMarketStatus().then(setKeys).catch(() => {});
  const [autoRaise, setAutoRaise] = useState(false);
  useEffect(() => {
    reload();
    getCrossPrefs().then((p) => setAutoRaise(!!p.autoRaise)).catch(() => {});
  }, []);
  return (
    <Card title={L.sMarkets}>
      <div class="srow col"><span class="srow-s">{L.mkIntro}</span></div>
      {anyConnected && <div class="srow col"><span class="srow-s mk-local">{L.mkScope}</span></div>}
      {MARKETS.map((m) => <MarketRow key={m} market={m} keys={keys} steamId={steamId} onChanged={reload} />)}
      {anyConnected && (
        <Row title={L.mkAutoRaise} sub={L.mkAutoRaiseSub}>
          <Toggle label={L.mkAutoRaise} checked={autoRaise} onChange={(v) => {
            setAutoRaise(v);
            setCrossPrefs({ autoRaise: v }).catch(() => {});
          }} />
        </Row>
      )}
    </Card>
  );
}

/**
 * Sign out of OpnSkin (and of the site, same session), at the very bottom of
 * the settings: a wide quiet button, red on a second tap to confirm. The panel
 * then goes back to its sign-in screen.
 */
function SignOut({ onDone }: { onDone: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    if (!confirm) return setConfirm(true);
    setBusy(true);
    setErr(null);
    try {
      await logout();
      invalidateAll();
      onDone();
    } catch (e) {
      setErr(errorMessage(e, L.error));
      setBusy(false);
    }
  };
  return (
    <div class="signout">
      <button class={`btn big signout-btn ${confirm ? 'armed' : ''}`} onClick={go} disabled={busy}>
        {busy ? <Spinner /> : null}
        {confirm ? L.logoutConfirm : L.logout}
      </button>
      {confirm && !busy ? (
        <button class="btn ghost small" onClick={() => setConfirm(false)}>{L.cancel}</button>
      ) : (
        <span class="signout-sub">{L.logoutSub}</span>
      )}
      {err && <span class="err">{err}</span>}
    </div>
  );
}

export function Settings({
  settings,
  onChange,
  onBack,
  user,
  onUserChanged,
}: {
  settings: CompanionSettings;
  onChange: (patch: Patch) => void;
  onBack: () => void;
  user: PopupState['user'];
  onUserChanged: () => void;
}) {
  const [more, setMore] = useState(false);
  const set = (k: keyof CompanionSettings) => (v: boolean) => onChange({ [k]: v } as Patch);

  const toggleNotify = (v: boolean) => {
    if (!v) return onChange({ notify: false });
    // Asked on this click: browsers only grant permissions on a user gesture.
    chrome.permissions
      .request({ permissions: ['notifications'] })
      .then((ok) => ok && onChange({ notify: true }))
      .catch(() => {});
  };

  return (
    <>
      <SubHeader title={L.settings} onBack={onBack} />
      <div class="scroll">
        <div class="view settings2">
          <Card title={L.sAccount}>
            <Row
              icon={user?.avatar ? <img src={user.avatar} alt="" /> : <IconUser size={16} />}
              title={user?.name ?? 'OpnSkin'}
              sub={user?.steamId ? `Steam ${user.steamId}` : undefined}
            >
              <button class="icon-btn" title="opnskin.com" onClick={() => openTab(site('/profile'))}><IconExternal size={15} /></button>
            </Row>
            <EmailRow user={user} onSaved={onUserChanged} />
            <Row icon={<IconSync size={16} />} title={L.syncTradeUrl} sub={L.syncTradeUrlShort}>
              <Toggle label={L.syncTradeUrl} checked={settings.syncTradeUrl} onChange={set('syncTradeUrl')} />
            </Row>
          </Card>

          <Card title={L.sSelling}>
            <Row icon={<IconBolt size={16} />} title={L.autoDelist} sub={L.autoDelistShort}>
              <Toggle label={L.autoDelist} checked={settings.autoDelist} onChange={set('autoDelist')} />
            </Row>
            <Row icon={<IconSend size={16} />} title={L.notifToggle} sub={L.notifShort}>
              <Toggle label={L.notifToggle} checked={settings.notify} onChange={toggleNotify} />
            </Row>
          </Card>

          <MarketsCard steamId={user?.steamId ?? null} />

          <Card title={L.sDisplay}>
            <Row title={L.sCurrency}>
              <select class="sselect" value={settings.currency} onChange={(e) => onChange({ currency: (e.currentTarget as HTMLSelectElement).value })}>
                {CURRENCIES.map((c) => <option value={c}>{c}</option>)}
              </select>
            </Row>
            <Row title={L.sRefPrice} sub={L.sRefPriceSub}>
              <Seg
                value={settings.priceSource}
                options={[{ v: 'cash', l: L.sCash }, { v: 'steam', l: 'Steam' }]}
                onChange={(v) => onChange({ priceSource: v })}
              />
            </Row>
          </Card>

          <Card title={L.sOnSteam}>
            <Row icon={<IconSteam size={16} />} title={L.sSteamMaster} sub={L.sSteamMasterSub}>
              <Toggle label={L.sSteamMaster} checked={settings.enabled} onChange={set('enabled')} />
            </Row>
            {settings.enabled && (
              <button class="srow more" onClick={() => setMore((m) => !m)} aria-expanded={more}>
                <span class="srow-main"><span class="srow-t">{L.sCustomize}</span></span>
                <span class={`chev ${more ? 'up' : ''}`} aria-hidden="true" />
              </button>
            )}
            {settings.enabled && more && (
              <div class="sgroup">
                <div class="sgroup-t">{L.sWhere}</div>
                <div class="tchips">
                  <Chip on={settings.inventory} label={L.sInventory} onChange={set('inventory')} />
                  <Chip on={settings.market} label={L.sMarket} onChange={set('market')} />
                  <Chip on={settings.trade} label={L.sTradeOffers} onChange={set('trade')} />
                  <Chip on={settings.offers} label={L.sOffersList} onChange={set('offers')} />
                  <Chip on={settings.profile} label={L.sProfiles} onChange={set('profile')} />
                </div>
                <div class="sgroup-t">{L.sWhat}</div>
                <div class="tchips">
                  <Chip on={settings.showSecondary} label={L.sOtherPrice} onChange={set('showSecondary')} />
                  <Chip on={settings.showTrend} label={L.sTrend} onChange={set('showTrend')} />
                  <Chip on={settings.showChart} label={L.sChart} onChange={set('showChart')} />
                  <Chip on={settings.showFloat} label={L.sFloat} onChange={set('showFloat')} />
                  <Chip on={settings.showTradeLock} label={L.sTradeLock} onChange={set('showTradeLock')} />
                  <Chip on={settings.show3d} label={L.s3d} onChange={set('show3d')} />
                </div>
                <div class="sgroup-t">{L.sBadge}</div>
                <Seg
                  value={settings.badgePosition}
                  options={[
                    { v: 'auto', l: L.sAuto },
                    { v: 'bottom-left', l: L.sBottomLeft },
                    { v: 'top-right', l: L.sTopRight },
                  ]}
                  onChange={(v) => onChange({ badgePosition: v })}
                />
              </div>
            )}
          </Card>

          <SignOut onDone={onUserChanged} />

          <footer class="sfoot">
            <span>OpnSkin v{chrome.runtime.getManifest().version}</span>
            <a href="#" onClick={(e) => (e.preventDefault(), openTab(site('/')))}>opnskin.com</a>
            <a href="#" onClick={(e) => (e.preventDefault(), openTab(site('/terms')))}>{L.terms}</a>
          </footer>
        </div>
      </div>
    </>
  );
}
