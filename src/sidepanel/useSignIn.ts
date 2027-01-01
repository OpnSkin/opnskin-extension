import { useEffect, useRef, useState } from 'preact/hooks';
import { LOGIN_URL, LOGIN_WINDOW_KEY, sendLoginCode, signInQuietly, type CodeResult, type LoginResult } from '../steam/opnskin-login';
import { useRuntimeEvent } from './shared';

/** Longer than the two Steam requests may take. */
const STUCK_MS = 45_000;

/** idle: the button. busy: signing in. window: waiting for the small Steam window. */
export type SignInStep = 'idle' | 'busy' | 'window' | 'twofa' | 'banned' | 'failed';

/**
 * Signing in from the panel (Login, and "switch to this account" on the home
 * screen). Nothing opens unless Steam needs the user; then a small window does,
 * and closing it gives the button back.
 */
export function useSignIn() {
  const [step, setStep] = useState<SignInStep>('idle');
  const windowId = useRef<number | null>(null);

  const settle = (result: LoginResult | CodeResult) => {
    if (result === 'ok') chrome.runtime.sendMessage({ type: 'SP_SIGNED_IN' }).catch(() => {});
    else setStep(result === 'twofa' || result === 'banned' ? result : 'failed');
  };

  const openWindow = async () => {
    setStep('window');
    try {
      windowId.current = (await chrome.windows.create({ url: LOGIN_URL, type: 'popup', width: 520, height: 720 }))?.id ?? null;
      await chrome.storage.session.set({ [LOGIN_WINDOW_KEY]: windowId.current });
    } catch {
      setStep('failed');
    }
  };

  const signIn = async () => {
    setStep('busy');
    const result = await signInQuietly();
    if (result === 'window') await openWindow();
    else settle(result);
  };

  useEffect(() => {
    const onClosed = (id: number) => {
      if (id !== windowId.current) return;
      windowId.current = null;
      chrome.storage.session.remove(LOGIN_WINDOW_KEY).catch(() => {});
      // Closed by the user. A finished sign-in has already moved on (SP_LOGIN_RESULT).
      setStep((s) => (s === 'window' ? 'idle' : s));
    };
    chrome.windows.onRemoved.addListener(onClosed);
    return () => chrome.windows.onRemoved.removeListener(onClosed);
  }, []);
  // The Steam window reached opnskin.com: the background closed it and says how it ended.
  useRuntimeEvent(['SP_LOGIN_RESULT'], (m) => {
    if (m.result === 'ok') setStep((s) => (s === 'window' ? 'busy' : s));
    else settle(m.result as LoginResult);
  });

  // Signed in, but the panel never got its account: the button comes back.
  useEffect(() => {
    if (step !== 'busy') return;
    const timer = setTimeout(() => setStep('failed'), STUCK_MS);
    return () => clearTimeout(timer);
  }, [step]);

  const sendCode = async (code: string): Promise<CodeResult> => {
    const result = await sendLoginCode(code);
    if (result === 'ok') setStep('busy');
    if (result === 'ok' || result === 'banned') settle(result);
    return result;
  };

  return { step, signIn, openWindow, sendCode, back: () => setStep('idle') };
}
