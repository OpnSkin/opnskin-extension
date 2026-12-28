/**
 * White.Market's partner API with the seller's own partner token (keys.ts):
 * listings and sales underway. White.Market gives API access on request, so a
 * seller asks them for it before a token exists.
 *
 * Contract: their partner documentation and published GraphQL schema
 * (https://api.white.market/docs_partner/, read 2026-12-25). The partner token
 * buys an access token valid 24 h. Prices are decimal strings in USD.
 *
 * Listings are always MANUAL: the item stays with the seller, who sends the
 * Steam offer; White.Market is then given its number (report-sent.ts). The
 * other mode has White.Market send offers with the seller's Steam session,
 * which is never handed over.
 */
import { currentFrom, steamImage, type MarketApi, type MarketSale, type SaleWait, type SiteListing } from './adapter';
import { marketRequest, MarketError } from './http';
import { tradePartner } from './trade-link';

const URL_ = 'https://api.white.market/graphql/partner';
/** What the buyer is promised: long enough not to sit at the computer, as DMarket's 12 h. */
const PROMISE = 'HOURS12';
const PAGE = 100;
const MAX_PAGES = 20;
const SESSION_KEY = 'opnskin_whitemarket_session';
/** Their access token lives 24 h: renewed a little before. */
const SESSION_MS = 23 * 60 * 60 * 1000;

interface Problem {
  message?: string;
  extensions?: { category?: string };
}
interface Answer<T> {
  data?: T | null;
  errors?: Problem[];
  extensions?: { warnings?: Problem[] };
}

async function post<T>(headers: Record<string, string>, query: string, variables?: object): Promise<T> {
  const r = await marketRequest<Answer<T>>('whitemarket', { method: 'POST', url: URL_, headers, body: JSON.stringify({ query, variables }) });
  // Refusals come with a 200: in `errors`, or as a warning beside an empty answer.
  const problem = r.errors?.[0] ?? (r.data && Object.values(r.data).some((v) => v != null) ? undefined : r.extensions?.warnings?.[0]);
  if (problem || !r.data) {
    const message = problem?.message ?? 'White.Market did not answer';
    const denied = /access denied|expired jwt|unauthori[sz]ed|invalid jwt/i.test(message);
    // "Connect the Chrome extension to continue", in the account's language: theirs, not ours.
    const code = /extension|расширени/i.test(message) ? 'CLIENT_MISSING' : problem?.extensions?.category;
    throw new MarketError(message, denied ? 401 : 400, code);
  }
  return r.data;
}

async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The access token, kept for the browser session (never on disk), per partner token. */
async function session(partnerToken: string, fresh = false): Promise<string> {
  const owner = await digest(partnerToken);
  if (!fresh) {
    const kept = (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY] as { owner: string; token: string; at: number } | undefined;
    if (kept?.owner === owner && Date.now() - kept.at < SESSION_MS) return kept.token;
  }
  const r = await post<{ auth_token: { accessToken: string } }>({ 'X-partner-token': partnerToken }, 'mutation { auth_token { accessToken } }');
  const token = r.auth_token.accessToken;
  await chrome.storage.session.set({ [SESSION_KEY]: { owner, token, at: Date.now() } });
  return token;
}

async function call<T>(partnerToken: string, query: string, variables?: object): Promise<T> {
  const as = (token: string) => post<T>({ Authorization: `Bearer ${token}` }, query, variables);
  try {
    return await as(await session(partnerToken));
  } catch (e) {
    if (!(e instanceof MarketError) || e.status !== 401) throw e;
    return as(await session(partnerToken, true)); // the kept access token ran out
  }
}

const usd = (cents: number) => ({ value: (Math.round(cents) / 100).toFixed(2), currency: 'USD' });
const cents = (money: Money | null | undefined): number | null => {
  const n = money?.currency === 'USD' ? Number(money.value) : NaN;
  return Number.isFinite(n) ? Math.round(n * 100) : null;
};

interface Money {
  value: string;
  currency: string;
}
interface Item {
  assetId: string;
  nameHash: string | null;
  description: { icon: string | null } | null;
}
interface Product {
  id: string;
  price: Money;
  item: Item | null;
}
export interface WhiteDeal {
  id: string;
  status: string;
  price: Money;
  receiverTradeUrl: string | null;
  expiredAt: string;
  settlementTimeAt: string | null;
  product: { id: string };
  item: Item | null;
}

export const QUERIES = {
  account: 'query { person_profile { steamId steamName steamTradeUrl canSell } }',
  listings: `query ($page: ForwardPaginationInput) {
  market_my(forwardPagination: $page) {
    edges { node { id price { value currency } item { assetId nameHash description { icon } } } }
    pageInfo { hasNextPage endCursor }
  }
}`,
  deals: `query ($statuses: [MarketDealStatus!]) {
  deal_seller_list(statusesWith: $statuses) {
    id status price { value currency } receiverTradeUrl expiredAt settlementTimeAt
    product { id }
    item { assetId nameHash description { icon } }
  }
}`,
  list: `mutation ($asset: String, $price: MoneyInput!, $promise: DeliveryPromise) {
  market_new(assetId: $asset, price: $price, deliveryType: MANUAL, deliveryPromise: $promise) { id deliveryType }
}`,
  reprice: 'mutation ($id: String!, $price: MoneyInput!) { market_edit(marketProductId: $id, price: $price) { id } }',
  remove: 'mutation ($id: String!) { market_remove(marketProductId: $id) { id } }',
  sent: 'mutation ($id: Uuid, $offer: String!) { deal_steam_offer_sent(id: $id, offerId: $offer) { id } }',
};

/** Their statuses with a buyer: the step it is at, and what it waits for. */
const DEAL: Record<string, [step: number, wait: SaleWait]> = {
  INITIATED: [0, 'site'],
  HOLD: [0, 'site'],
  BUYER_CANCEL_REQUESTED: [0, 'site'],
  QUEUED: [1, 'site'],
  WAITING_STEAM_QUEUE: [1, 'site'],
  SELLER_SENDING_STEAM_OFFER: [1, 'send'],
  NEED_CONFIRMATION: [1, 'confirm'],
  OFFERED: [2, 'buyer'],
  SELLER_OFFERED: [2, 'buyer'],
  EXCHANGED: [3, 'protection'],
};

const time = (iso: string | null) => (iso ? Date.parse(iso) || null : null);

export function whiteSale(d: WhiteDeal): MarketSale {
  const [step, wait] = DEAL[d.status] ?? [0, 'site'];
  const link = d.receiverTradeUrl;
  return {
    id: d.id,
    market: 'whitemarket',
    listingId: d.product.id,
    asset: d.item?.assetId ?? null,
    name: d.item?.nameHash ?? null,
    image: steamImage(d.item?.description?.icon),
    priceCents: cents(d.price) ?? 0,
    step,
    wait,
    until: wait === 'protection' ? time(d.settlementTimeAt) : wait === 'site' ? null : time(d.expiredAt),
    ...(wait === 'send' && link && tradePartner(link) ? { sendTo: { tradeUrl: link, ref: d.id } } : {}),
  };
}

async function listings(token: string): Promise<SiteListing[] | null> {
  const out: SiteListing[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { market_my: r }: { market_my: { edges: Array<{ node: Product }>; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } =
      await call(token, QUERIES.listings, { page: { first: PAGE, after } });
    for (const { node } of r.edges ?? []) {
      out.push({
        id: node.id,
        asset: node.item?.assetId ?? null,
        priceCents: cents(node.price),
        forSale: true,
        name: node.item?.nameHash,
        image: steamImage(node.item?.description?.icon),
      });
    }
    if (!r.pageInfo.hasNextPage || !r.pageInfo.endCursor) return out;
    after = r.pageInfo.endCursor;
  }
  return null;
}

export function whitemarketApi(token: string): MarketApi {
  return {
    account: async () => {
      const { person_profile: p } = await call<{ person_profile: { steamId: string | null; steamName: string | null; steamTradeUrl: string | null; canSell: boolean | null } }>(token, QUERIES.account);
      // Said when connecting, rather than at the first listing.
      if (!p.steamTradeUrl) throw new MarketError('No Steam trade link on White.Market', 400, 'TRADE_URL_REQUIRED');
      if (p.canSell === false) throw new MarketError('This White.Market account cannot sell', 400, 'SELLER_BLOCKED');
      return { name: p.steamName ?? 'White.Market', steamId: p.steamId };
    },
    list: async (asset, price) => {
      const { market_new: p } = await call<{ market_new: { id: string; deliveryType: string } }>(token, QUERIES.list, { asset, price: usd(price), promise: PROMISE });
      return { id: p.id };
    },
    reprice: async (id, price) => {
      const { market_edit: p } = await call<{ market_edit: { id: string } }>(token, QUERIES.reprice, { id, price: usd(price) });
      return { id: p.id };
    },
    delist: async (id) => {
      try {
        await call(token, QUERIES.remove, { id });
      } catch (e) {
        // Already gone is fine; anything still listed is not.
        const still = await listings(token).catch(() => null);
        if (!still || still.some((l) => l.id === id)) throw e;
        const sold = await openDeals(token).catch(() => null);
        if (!sold || sold.some((d) => d.product.id === id)) throw e;
      }
    },
    listings: () => listings(token),
    current: async (followed) => currentFrom(await listings(token).catch(() => null), followed),
    openSales: async () => (await openDeals(token)).map(whiteSale),
    reportSent: async (ref, offer) => {
      await call(token, QUERIES.sent, { id: ref, offer });
    },
  };
}

async function openDeals(token: string): Promise<WhiteDeal[]> {
  return (await call<{ deal_seller_list: WhiteDeal[] }>(token, QUERIES.deals, { statuses: Object.keys(DEAL) })).deal_seller_list;
}
