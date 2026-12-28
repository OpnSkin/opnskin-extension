import { useEffect, useState } from 'preact/hooks';
import { L } from './i18n';
import { IconSteam, IconCheck } from './icons';
import { LOGIN_ORIGIN, hasLoginAccess } from '../steam/access-token';

/**
 * The small window opnskin.com opens to turn automatic Steam reconnection on:
 * Chrome grants the optional login.steampowered.com access only from an
 * extension page, on a click in it. Then the extension reloads (the running
 * service worker only gets new host access after a restart, as with CSFloat),
 * which also closes this window.
 */
export function AutoLogin() {
  const [done, setDone] = useState(false);
  useEffect(() => {
    hasLoginAccess().then((on) => on && setDone(true));
  }, []);
  const allow = () =>
    chrome.permissions
      .request({ origins: [LOGIN_ORIGIN] })
      .then((ok) => {
        if (!ok) return;
        setDone(true);
        setTimeout(() => chrome.runtime.reload(), 900);
      })
      .catch(() => {});
  return (
    <div class="login">
      <div class="login-hero">
        <div class="login-mark">{done ? <IconCheck size={22} /> : <IconSteam size={22} />}</div>
        <h1>{L.loginAccessToggle}</h1>
        <p class="sub">{done ? L.loginAccessDone : L.loginAccessExplain}</p>
      </div>
      {!done && (
        <div class="login-cta">
          <button class="btn primary" onClick={allow}>{L.loginAccessAllow}</button>
        </div>
      )}
    </div>
  );
}
