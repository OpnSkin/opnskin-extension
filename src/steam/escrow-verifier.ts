/**
 * Escrow Verifier — verification at escrow expiry.
 *
 * At escrow expiry (8 days), this module checks transactions in both
 * IN_ESCROW (expired) and PENDING_VERIFICATION status:
 *
 *   1. Re-checks Trade History to detect rollbacks
 *   2. Falls back to authenticated inventory check with tradable status
 *
 * Buyer: checks item is in inventory AND tradable=true (trade protection lifted)
 *   → found + tradable → RELEASE
 *   → found + not tradable → WAIT (still trade-locked)
 *
 * Seller: checks Trade History is still complete (no rollback)
 *   → no rollback + item NOT returned → RELEASE
 *   → item returned → ADMIN_REVIEW
 *
 * Called every 3 minutes by the background alarm.
 */

import { errorMessage } from '../utils/errors';
import { checkAccountAfterReversal } from './trade-eligibility';
import { getAccessToken } from './access-token';
import { apiGet, apiPost, getOpnSkinSteamId } from '../api/opnskin-client';
import { recheckTradeHistoryForRollback, type EscrowTradeInfo } from './trade-history';
import { steamAccountMatches } from './trade-monitor';
import type { SteamInventoryPage } from './steam-types';
import { captureError } from '../utils/sentry';

interface PendingVerification {
  transactionId: string;
  role: 'buyer' | 'seller';
  expectedAssetId?: string;
  newAssetId?: string;
  itemClassId?: string;
  itemInstanceId?: string;
  itemName?: string;
  tradeOfferId?: string;
  steamTradeId?: string;
  otherSteamId?: string;
}

interface PendingVerificationsResponse {
  verifications: PendingVerification[];
}

interface OwnInventoryItem {
  assetid: string;
  classid: string;
  instanceid?: string;
  tradable: boolean;
}

/**
 * Fetch the user's own CS2 inventory (authenticated, shows trade-locked items).
 * Returns tradable status for each item by joining assets with descriptions.
 */
async function fetchOwnInventory(steamId: string): Promise<OwnInventoryItem[]> {
  const url = `https://steamcommunity.com/inventory/${steamId}/730/2?l=english&count=2000`;

  const resp = await fetch(url, {
    credentials: 'include',
    headers: {
      'Accept': 'application/json, text/plain, */*',
    },
  });

  if (!resp.ok) {
    throw new Error(`Steam inventory HTTP ${resp.status}`);
  }

  const data: SteamInventoryPage | null = await resp.json();
  const assets = data?.assets || [];
  const descriptions = data?.descriptions || [];

  // Build a map of classid_instanceid → tradable from descriptions
  const tradableMap = new Map<string, boolean>();
  for (const desc of descriptions) {
    const key = `${desc.classid}_${desc.instanceid}`;
    tradableMap.set(key, desc.tradable === 1 || desc.tradable === true);
  }

  return assets.map((a) => ({
    assetid: a.assetid,
    classid: a.classid,
    instanceid: a.instanceid,
    tradable: tradableMap.get(`${a.classid}_${a.instanceid}`) ?? false,
  }));
}

/**
 * Check pending verifications from the backend.
 * For each, check the user's inventory and report results.
 */
export async function checkPendingVerifications(): Promise<void> {
  let accessToken;
  try {
    accessToken = await getAccessToken();
  } catch {
    return; // Not logged into Steam
  }

  if (!accessToken.steamId) return;

  let verifications: PendingVerification[];
  try {
    const resp = await apiGet<PendingVerificationsResponse>('/api/extension/pending-verifications');
    verifications = resp.verifications;
  } catch (err) {
    if (errorMessage(err) === 'NOT_AUTHENTICATED') return;
    console.error('[OPNSKIN] Failed to fetch pending verifications:', errorMessage(err));
    return;
  }

  if (!verifications?.length) return;

  // Everything below reads the Steam account this browser is logged into. On
  // any other account than the OpnSkin one, the inventory and the history are
  // someone else's, and the verdict would be too: a buyer's item reported
  // missing, a seller's reported not returned. Stand down, as the monitor does.
  let expectedSteamId: string | null;
  try {
    expectedSteamId = await getOpnSkinSteamId();
  } catch (err) {
    console.warn('[OPNSKIN] Verification: OpnSkin account lookup failed:', errorMessage(err));
    return;
  }
  if (!expectedSteamId) return;
  if (!(await steamAccountMatches(accessToken, expectedSteamId))) return;
  // The check may have swapped in a fresh token; use the one it settled on.
  // Strict here: the inventory URL below is built from this steamId.
  try {
    accessToken = await getAccessToken();
  } catch {
    return;
  }
  if (accessToken.steamId !== expectedSteamId) return;

  console.log(`[OPNSKIN] ${verifications.length} pending verification(s) to check`);

  let inventory: OwnInventoryItem[];
  try {
    inventory = await fetchOwnInventory(accessToken.steamId);
  } catch (err) {
    console.error('[OPNSKIN] Failed to fetch own inventory for verification:', errorMessage(err));
    captureError(err, { context: 'checkPendingVerifications' });
    return;
  }

  for (const v of verifications) {
    // ── Step 1: Re-check Trade History for rollbacks since J+0 ──
    const escrowTradeInfo: EscrowTradeInfo = {
      transactionId: v.transactionId,
      tradeOfferId: v.tradeOfferId || '',
      steamTradeId: v.steamTradeId,
      expectedAssetId: v.expectedAssetId,
      newAssetId: v.newAssetId,
      itemClassId: v.itemClassId,
      itemInstanceId: v.itemInstanceId,
      role: v.role,
      otherSteamId: v.otherSteamId,
    };

    try {
      const historyResult = await recheckTradeHistoryForRollback(escrowTradeInfo);

      if (historyResult.status === 'rollback') {
        console.warn(`[OPNSKIN] Verification: tx=${v.transactionId} Trade History ROLLBACK (status=${historyResult.steamTradeStatus})`);
        try {
          await apiPost('/api/extension/trade-reversal', {
            transactionId: v.transactionId,
            reason: `verification_recheck_rollback_status_${historyResult.steamTradeStatus}`,
            steamTradeId: v.steamTradeId,
          });
          if (v.steamTradeId) await checkAccountAfterReversal(v.steamTradeId);
        } catch (err) {
          console.error(`[OPNSKIN] Failed to report reversal for tx ${v.transactionId}:`, err);
          captureError(err, { context: 'verificationRecheckReversal', transactionId: v.transactionId });
        }
        continue; // Skip inventory check
      }

      if (historyResult.status === 'complete') {
        console.log(`[OPNSKIN] Verification: tx=${v.transactionId} Trade History still Complete`);
        // For buyer: found=true (trade complete, item is theirs)
        // For seller: found=false (item NOT returned, no reversal)
        const found = v.role === 'buyer';
        try {
          await apiPost('/api/extension/verify-item', {
            transactionId: v.transactionId,
            found,
            role: v.role,
          });
        } catch (err) {
          console.error(`[OPNSKIN] Failed to report verification for tx ${v.transactionId}:`, err);
          captureError(err, { context: 'reportVerification', transactionId: v.transactionId });
        }
        continue; // Skip inventory check
      }

      // not_found → fall through to inventory check
      console.log(`[OPNSKIN] Verification: tx=${v.transactionId} Trade History not found, falling through to inventory`);
    } catch (err) {
      console.error(`[OPNSKIN] Trade History recheck failed for tx ${v.transactionId}:`, err);
      captureError(err, { context: 'recheckTradeHistory', transactionId: v.transactionId });
      // Fall through to inventory check
    }

    // ── Step 2: Inventory check ──
    let found = false;
    let tradable = false;

    if (v.role === 'buyer') {
      // Buyer: strict assetId match only. classId+instanceId is an item-type
      // identifier, not an instance identifier — a buyer who already owned the
      // same skin before the purchase would trigger a false positive.
      //
      // Without a trustworthy newAssetId there is nothing to look up, and
      // "not found" would be a verdict about our missing data, not about the
      // item: it sent the trade to admin review. Report nothing instead; the
      // trade history above (anchored on the Steam tradeid) is what catches a
      // rollback, and the buyer can still report a problem. An id equal to
      // the item's instanceid is the stand-in older servers stored, not an
      // assetid.
      const assetId = v.newAssetId && v.newAssetId !== v.itemInstanceId ? v.newAssetId : null;
      if (!assetId) {
        console.warn(`[OPNSKIN] Verification (inventory): tx=${v.transactionId} has no usable newAssetId, skipping the inventory check`);
        continue;
      }
      const matchedItem = inventory.find(a => a.assetid === assetId);
      if (matchedItem) {
        found = true;
        tradable = matchedItem.tradable;
      }
    } else {
      // Seller: check if item RETURNED to their inventory (reversal signal).
      // classId+instanceId is acceptable HERE because a false positive means
      // "item returned" → admin review (conservative). If the seller already
      // had another copy of the same item, it's still flagged for review —
      // that's safer than falsely releasing funds.
      if (v.itemClassId && v.itemInstanceId) {
        found = inventory.some(a => a.classid === v.itemClassId && a.instanceid === v.itemInstanceId);
      }
    }

    console.log(`[OPNSKIN] Verification (inventory): tx=${v.transactionId} role=${v.role} found=${found} tradable=${tradable}`);

    try {
      await apiPost('/api/extension/verify-item', {
        transactionId: v.transactionId,
        found,
        tradable,
        role: v.role,
      });
    } catch (err) {
      console.error(`[OPNSKIN] Failed to report verification for tx ${v.transactionId}:`, err);
      captureError(err, { context: 'reportVerification', transactionId: v.transactionId });
    }
  }
}
