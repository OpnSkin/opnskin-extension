/** CSFloat's trades and DMarket's deals, put in the same five steps as an OpnSkin trade. */
import { steamImage, type MarketSale, type SaleWait } from './adapter';
import type { CsfloatTrade } from './csfloat';
import { dealSteamAssetId, type DmarketDeal } from './dmarket';
import type { RememberedItem } from './market-memory';

/** A date from either API; absent, or Go's zero date, is null. */
function ms(v: unknown): number | null {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return t > Date.UTC(2020, 0, 1) ? t : null;
}

/** Steam's trade offer states: accepted, and accepted but held. */
const STEAM_ACCEPTED = new Set([3, 11]);

export function csfloatSale(t: CsfloatTrade): MarketSale {
  const item = t.contract?.item;
  const protectedUntil = ms(t.trade_protection_ends_at) ?? ms(t.verify_sale_at);
  const base = {
    id: String(t.id),
    market: 'csfloat' as const,
    listingId: t.contract_id ? String(t.contract_id) : undefined,
    asset: item?.asset_id ? String(item.asset_id) : null,
    name: item?.market_hash_name ?? null,
    image: steamImage(item?.icon_url),
    priceCents: t.contract?.price ?? 0,
  };
  if (t.state === 'queued') return { ...base, step: 0, wait: 'accept', until: null };
  if (STEAM_ACCEPTED.has(t.steam_offer?.state ?? -1) || protectedUntil) return { ...base, step: 3, wait: 'protection', until: protectedUntil };
  if (ms(t.steam_offer?.sent_at)) return { ...base, step: 2, wait: 'buyer', until: null };
  return { ...base, step: 1, wait: 'send', until: null };
}

const DMARKET_STEP: Record<string, number> = { LOCKED: 0, AWAITING_SELLER_ACCEPT: 0, COMMITTED: 1, AWAITING_TRADE: 2, AWAITING_TERMINAL: 3 };

export function dmarketSale(d: DmarketDeal, known: Record<string, RememberedItem>): MarketSale {
  const asset = dealSteamAssetId(d);
  const frozen = d.phase === 'FROZEN';
  const phase = (frozen ? d.frozenFrom : d.phase) ?? '';
  const step = DMARKET_STEP[phase] ?? 0;
  const [wait, until]: [SaleWait, number | null] =
    frozen || phase === 'LOCKED' ? ['site', null]
    : phase === 'AWAITING_SELLER_ACCEPT' ? ['accept', ms(d.sellerAcceptDeadlineTime)]
    : phase === 'COMMITTED' ? [d.nextAction === 'SELLER_CONFIRM_TRADE' ? 'confirm' : 'send', ms(d.offerCreateDeadlineTime)]
    : phase === 'AWAITING_TRADE' ? ['buyer', ms(d.buyerAcceptDeadlineTime)]
    : phase === 'AWAITING_TERMINAL' ? ['protection', ms(d.protectionEndTime)]
    : ['site', null];
  // "instance:class:asset:app": Steam serves a picture by class.
  const classId = typeof d.assetId === 'string' ? d.assetId.split(':')[1] : undefined;
  return {
    id: String(d.dealId ?? d.offerId ?? asset),
    market: 'dmarket',
    asset,
    name: (asset && known[asset]?.name) || null,
    image: (asset && known[asset]?.image) || (/^\d+$/.test(classId ?? '') ? `https://community.cloudflare.steamstatic.com/economy/image/class/730/${classId}/96fx96f` : null),
    priceCents: Number(d.amountCents) || 0,
    step,
    wait,
    until,
  };
}
