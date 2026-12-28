/** One request to a marketplace's API, with a refusal the panel can word. */
import { MARKET_LABEL, MARKET_ORIGINS, type Market } from './keys';

const TIMEOUT_MS = 20_000;

export class MarketError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string | number) {
    super(message);
  }
}

export interface MarketRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** The JSON text itself: DMarket signs these exact bytes. */
  body?: string;
  /** The site's own words and code in a refusal. */
  refusal?: (data: unknown) => { message?: string; code?: string | number };
}

const plainRefusal = (data: unknown) => (data ?? {}) as { message?: string; code?: string | number };

export async function marketRequest<T>(market: Market, r: MarketRequest): Promise<T> {
  const site = MARKET_LABEL[market];
  let resp: Response;
  try {
    resp = await fetch(r.url, {
      method: r.method,
      headers: { ...r.headers, ...(r.body ? { 'Content-Type': 'application/json' } : {}) },
      body: r.body,
      credentials: 'omit',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    // No answer at all (blocked, offline, refused, timed out): say which call and the browser's own reason.
    const { host, pathname } = new URL(r.url);
    const why = `${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? e}`;
    const granted = await chrome.permissions.contains({ origins: [MARKET_ORIGINS[market]] }).catch(() => false);
    throw new MarketError(
      granted
        ? `${site} did not answer (${r.method} ${pathname}; ${why}): network, timeout, or another extension blocking ${host}`
        : `${site} access not allowed: reconnect ${site} in Settings`,
      0,
    );
  }
  const data: unknown = await resp.json().catch(() => null);
  if (!resp.ok) {
    const { message, code } = (r.refusal ?? plainRefusal)(data);
    throw new MarketError(message ?? `${site} ${resp.status}`, resp.status, code);
  }
  return data as T;
}
