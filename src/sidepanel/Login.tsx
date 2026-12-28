import { useEffect, useState } from 'preact/hooks';
import { L } from './i18n';
import { site, openTab, Spinner } from './shared';
import { fetchPersona, type SteamPersona } from '../steam/own-account';
import { OPNSKIN_BASE_URL } from '../api/opnskin-client';
import { IconSteam, IconTag, IconBolt, IconTrend } from './icons';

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
  const [waiting, setWaiting] = useState(false);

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

  const signIn = () => {
    setWaiting(true);
    openTab(`${OPNSKIN_BASE_URL}/api/auth/steam?redirect=${encodeURIComponent('/extension/connected')}`);
  };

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
          <button class="btn ghost small" onClick={signIn}>{L.otherAccount}</button>
        )}
        {checked && !sessionId && (
          <p class="hint">
            {L.steamSignedOut}.{' '}
            <a href="#" onClick={(e) => (e.preventDefault(), openTab('https://steamcommunity.com/login/home/'))}>{L.openSteam}</a>
          </p>
        )}
        {waiting && <p class="hint">{L.waitingLogin}</p>}
        <p class="terms">
          {L.loginTerms}{' '}
          <a href="#" onClick={(e) => (e.preventDefault(), openTab(site('/terms')))}>{L.terms}</a>.
        </p>
      </div>
    </div>
  );
}
