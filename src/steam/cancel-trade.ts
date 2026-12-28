/**
 * Cancel an outgoing Steam trade offer the seller created.
 *
 * Steam's `IEconService/CancelTradeOffer` WebAPI endpoint was removed from
 * the public surface (verified 2026-05-24: all variants return 404). The
 * only path remaining is the cookie-session POST that Steam's own web UI
 * uses when the user clicks "Cancel" on the Sent Offers page:
 *
 *   POST https://steamcommunity.com/tradeoffer/<id>/cancel
 *   Cookie: sessionid=...; steamLoginSecure=...
 *   Body: sessionid=<csrf>
 *
 * We read the `sessionid` cookie via chrome.cookies.get (requires the
 * "cookies" permission in manifest.json) and send the request with
 * `credentials: 'include'` so the auth cookie is attached automatically.
 *
 * Steam's response convention here is JSON-with-status-code, where the
 * body is `{ success: <EResult> }`:
 *   1  = OK (trade cancelled)
 *   28 = TradeOfferNotInActiveState — buyer accepted/declined concurrently
 *   42 = NoMatch — tradeofferid doesn't exist
 *
 * EResult 28 is the catch-up signal: we return alreadyAccepted=true so the
 * caller skips the OpnSkin-side cancel and lets the normal IN_ESCROW flow
 * take over (no false cancel, no scam scenario).
 */

import { errorMessage } from '../utils/errors';

export interface CancelTradeResult {
  /** True if Steam confirmed cancellation (or the trade is already gone). */
  success: boolean;
  /** Set when Steam reports the trade is no longer active — caller must NOT confirm cancel. */
  alreadyAccepted?: boolean;
  /**
   * Set on EResult 42 (NoMatch): this Steam account has no such offer. The
   * caller decides what that means; it is only conclusive on the right
   * account, and only once the offer's own state confirms it.
   */
  noMatch?: boolean;
  /** Short reason for telemetry / banner. */
  error?: string;
}

export async function cancelOutgoingTradeOffer(
  tradeOfferId: string,
): Promise<CancelTradeResult> {
  // 1. Read the CSRF sessionid from steamcommunity.com cookies. Failure
  //    here usually means the user isn't logged into Steam Web — we
  //    surface the error and let the backend's cron retry on the next
  //    tick (user might re-login between two polls).
  let sessionid: string | undefined;
  try {
    const cookie = await chrome.cookies.get({
      url: 'https://steamcommunity.com',
      name: 'sessionid',
    });
    sessionid = cookie?.value;
  } catch (err) {
    return { success: false, error: `cookies.get failed: ${errorMessage(err)}` };
  }
  if (!sessionid) {
    return { success: false, error: 'no sessionid cookie (Steam Web not signed in)' };
  }

  // 2. POST the cancel. credentials:'include' sends the steamLoginSecure
  //    cookie that authenticates the request; the body carries the
  //    sessionid as Steam's CSRF token.
  let res: Response;
  try {
    res = await fetch(`https://steamcommunity.com/tradeoffer/${tradeOfferId}/cancel`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ sessionid }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    return { success: false, error: errorMessage(err, 'network error') };
  }

  // 3. Parse the response. Steam's convention here is inconsistent:
  //    - HTTP 500 + JSON `{ success: <EResult> }` for logical errors
  //      (e.g. EResult 42 for unknown tradeofferid)
  //    - HTTP 200 sometimes with `{ success: 1 }`, sometimes with empty
  //      body, sometimes with HTML. We treat HTTP 200 as success unless
  //      the body explicitly says otherwise (EResult 28 = no longer
  //      active = catch-up signal).
  const rawText = await res.text().catch(() => '');
  let body: { success?: number } | null = null;
  try {
    body = rawText ? JSON.parse(rawText) : null;
  } catch {
    body = null; // non-json body (HTML, empty, etc.) — fall back to status
  }
  console.log(
    `[OPNSKIN] Cancel response status=${res.status} body=${rawText.substring(0, 200)}`,
  );

  // EResult 28 = TradeOfferNotInActiveState: buyer accepted/declined in
  // the gap between our T+2h flag and now. Don't confirm the cancel —
  // let escrow take over (catch-up path).
  if (body?.success === 28) {
    return { success: false, alreadyAccepted: true, error: 'trade no longer active' };
  }

  // HTTP 2xx → Steam processed the request. The body might say
  // `success: 1` or be silent — both are OK.
  if (res.ok) {
    console.log(`[OPNSKIN] Cancelled trade #${tradeOfferId}`);
    return { success: true };
  }

  if (body?.success === 42) {
    return { success: false, noMatch: true, error: 'no such trade offer (EResult 42)' };
  }

  // HTTP non-2xx with no recognized catch-up code → real error.
  return {
    success: false,
    error: `Steam EResult ${body?.success ?? 'unknown'} (status ${res.status})`,
  };
}
