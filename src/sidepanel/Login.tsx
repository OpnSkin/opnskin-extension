import { useEffect, useState } from 'preact/hooks';
import { L } from './i18n';
import { site, openTab, Spinner } from './shared';
import { useSignIn } from './useSignIn';
import type { CodeResult } from '../steam/opnskin-login';
import { fetchPersona, type SteamPersona } from '../steam/own-account';
import { IconSteam, IconTag, IconBolt, IconTrend } from './icons';

/** The two-factor code, checked on its own at the sixth digit. */
export function LoginCode({ send, onBack }: { send: (code: string) => Promise<CodeResult>; onBack: () => void }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false); // this sign-in is finished: start again

  const type = async (raw: string) => {
    const next = raw.replace(/\D/g, '').slice(0, 6);
    setCode(next);
    setError(null);
    if (next.length < 6 || busy) return;
    setBusy(true);
    const result = await send(next);
    if (result === 'ok') return; // the panel reloads
    setBusy(false);
    setCode('');
    setOver(result === 'expired' || result === 'locked');
    setError(L.codeError[result]);
  };

  return (
    <div class="login-code">
      <input
        class="field code"
        inputMode="numeric"
        autocomplete="one-time-code"
        placeholder="000000"
        aria-label={L.codeTitle}
        value={code}
        disabled={busy || over}
        onInput={(e) => type((e.target as HTMLInputElement).value)}
      />
      {busy && <Spinner />}
      {error && <p class="hint" role="status">{error}</p>}
      <button class="btn ghost small" onClick={onBack} disabled={busy}>{over ? L.retry : L.back}</button>
    </div>
  );
}

/**
 * Sign-in without leaving the panel. Steam OpenID, the site's own login: the
 * account is created on the first sign-in exactly as from opnskin.com, with
 * the same terms line. The extension never sends a Steam token anywhere; it
 * only reads which Steam account this browser is signed in to, to show it.
 */
export function Login({ steamId }: { steamId: string | null }) {
  const [persona, setPersona] = useState<SteamPersona | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(steamId);
  const [checked, setChecked] = useState(!!steamId);
  const { step, signIn, openWindow, sendCode, back } = useSignIn();
  const waiting = step === 'busy' || step === 'window';

  useEffect(() => {
    if (sessionId) return;
    chrome.runtime
      .sendMessage({ type: 'FETCH_ACCESS_TOKEN' })
      .then((r: any) => r?.success && r.steamId && setSessionId(r.steamId))
      .catch(() => {})
      .finally(() => setChecked(true));
  }, []);

  useEffect(() => {
    // Only a real name is worth showing: a bare Steam ID reads as an error.
    if (sessionId) fetchPersona(sessionId).then((p) => setPersona(p?.name ? p : null));
  }, [sessionId]);

  if (step === 'twofa') {
    return (
      <div class="login">
        <div class="login-hero">
          <div class="login-mark"><img src="../icons/icon128.png" alt="" /></div>
          <h1>{L.codeTitle}</h1>
          <p class="sub">{L.codeSub}</p>
        </div>
        <LoginCode send={sendCode} onBack={back} />
      </div>
    );
  }

  return (
    <div class="login">
      <div class="login-hero">
        <div class="login-mark">
          <img src="../icons/icon128.png" alt="" />
        </div>
        <h1>{L.loginTitle}</h1>
        <p class="sub">{L.loginSub}</p>
      </div>

      <ul class="feats">
        <li><span class="feat-i"><IconTag size={16} /></span>{L.featSell}</li>
        <li><span class="feat-i"><IconBolt size={16} /></span>{L.featDelist}</li>
        <li><span class="feat-i"><IconTrend size={16} /></span>{L.featPicks}</li>
      </ul>

      <div class="login-cta">
        {persona ? (
          <button class="btn primary big persona-btn" onClick={signIn} disabled={waiting}>
            {persona.avatar ? <img src={persona.avatar} alt="" /> : <IconSteam size={20} />}
            <span class="persona-txt">
              <span class="k">{L.connectAs}</span>
              <span class="v">{persona.name}</span>
            </span>
            {waiting ? <Spinner /> : <IconSteam size={18} />}
          </button>
        ) : (
          <button class="btn primary big" onClick={signIn} disabled={waiting || !checked}>
            <IconSteam size={18} />
            <span>{L.connect}</span>
            {waiting && <Spinner />}
          </button>
        )}
        {persona && (
          <button class="btn ghost small" onClick={openWindow} disabled={waiting}>{L.otherAccount}</button>
        )}
        {checked && !sessionId && !waiting && <p class="hint">{L.steamSignedOut}</p>}
        {step === 'window' && <p class="hint" role="status">{L.waitingLogin}</p>}
        {step === 'banned' && <p class="hint" role="status">{L.loginBanned}</p>}
        {step === 'failed' && (
          <p class="hint" role="status">
            {L.loginFailed}{' '}
            <a href="#" onClick={(e) => (e.preventDefault(), openWindow())}>{L.loginInWindow}</a>
          </p>
        )}
        <p class="terms">
          {L.loginTerms}{' '}
          <a href="#" onClick={(e) => (e.preventDefault(), openTab(site('/terms')))}>{L.terms}</a>.
        </p>
      </div>
    </div>
  );
}
