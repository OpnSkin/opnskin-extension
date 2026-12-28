/** The one place that knows how each site is spoken to: the rest goes through MarketApi. */
import { currentFrom, type ListingNow, type MarketApi, type SiteListing } from './adapter';
import { csfloatAccount, csfloatDelist, csfloatList, csfloatListing, csfloatOpenSales, csfloatReprice, csfloatStall, type CsfloatListing } from './csfloat';
import { dmarketAccount, dmarketActiveOffers, dmarketAssetId, dmarketDelist, dmarketList, dmarketOpenDeals, dmarketReprice } from './dmarket';
import { connectedMarkets, getMarketKeys, type Market, type MarketKeys } from './keys';
import { rememberedItems } from './market-memory';
import { csfloatSale, dmarketSale } from './sale-steps';
import { skinsApi } from './skins';
import { whitemarketApi } from './whitemarket';

function csfloatApi(key: string): MarketApi {
  const row = (l: CsfloatListing): SiteListing => ({
    id: String(l.id),
    asset: l.item?.asset_id ? String(l.item.asset_id) : null,
    priceCents: typeof l.price === 'number' ? l.price : null,
    forSale: !l.state || l.state === 'listed',
    name: l.item?.market_hash_name,
    image: l.item?.icon_url ? `https://community.cloudflare.steamstatic.com/economy/image/${l.item.icon_url}` : null,
  });
  return {
    account: () => csfloatAccount(key),
    list: async (asset, cents) => ({ id: String((await csfloatList(key, asset, cents)).id) }),
    reprice: async (id, cents) => {
      await csfloatReprice(key, id, cents);
      return { id };
    },
    delist: (id) => csfloatDelist(key, id),
    listings: async (steamId) => (await csfloatStall(key, steamId))?.map(row) ?? null,
    current: async (followed) => {
      const now = new Map<string, ListingNow>();
      for (const { asset, id } of followed) {
        try {
          const l = await csfloatListing(key, id);
          if (l === null || l.state === 'delisted') now.set(asset, { gone: true });
          // Any other state (sold, in a trade) is for the sales check: nothing concluded here.
          else if (l.state === 'listed') now.set(asset, { gone: false, id, priceCents: typeof l.price === 'number' ? l.price : null });
        } catch {
          /* CSFloat busy: nothing concluded this time */
        }
      }
      return now;
    },
    openSales: async () => (await csfloatOpenSales(key)).map(csfloatSale),
  };
}

function dmarketApi(keys: NonNullable<MarketKeys['dmarket']>): MarketApi {
  const listings = async (): Promise<SiteListing[] | null> =>
    (await dmarketActiveOffers(keys))?.map((o) => ({ id: o.offerId, asset: o.steamAssetId, priceCents: o.priceCents, forSale: true, name: o.title, image: o.image })) ?? null;
  return {
    account: () => dmarketAccount(keys),
    list: async (asset, cents) => {
      const id = await dmarketAssetId(keys, asset);
      if (!id) throw new Error('not in your DMarket inventory (sync Steam on DMarket)');
      return { id: (await dmarketList(keys, id, cents)).offerId };
    },
    reprice: async (id, cents) => ({ id: (await dmarketReprice(keys, id, cents)).offerId }),
    delist: (id) => dmarketDelist(keys, id),
    listings,
    current: async (followed) => currentFrom(await listings().catch(() => null), followed),
    openSales: async ({ stuck } = {}) => {
      const known = await rememberedItems();
      return (await dmarketOpenDeals(keys, stuck ? ['FROZEN'] : [])).map((d) => dmarketSale(d, known));
    },
  };
}

/** A site's client for the given keys, null when it has none. */
export function marketApi(market: Market, keys: MarketKeys): MarketApi | null {
  switch (market) {
    case 'csfloat': return keys.csfloat ? csfloatApi(keys.csfloat.apiKey) : null;
    case 'dmarket': return keys.dmarket ? dmarketApi(keys.dmarket) : null;
    case 'skins': return keys.skins ? skinsApi(keys.skins.apiKey) : null;
    case 'whitemarket': return keys.whitemarket ? whitemarketApi(keys.whitemarket.apiKey) : null;
  }
}

/** The sites with a key and the browser's permission, ready to use. */
export async function connectedApis(): Promise<Map<Market, MarketApi>> {
  const [markets, keys] = await Promise.all([connectedMarkets(), getMarketKeys()]);
  const apis = new Map<Market, MarketApi>();
  for (const m of markets) {
    const api = marketApi(m, keys);
    if (api) apis.set(m, api);
  }
  return apis;
}
