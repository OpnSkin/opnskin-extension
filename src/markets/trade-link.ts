/** Steam trade links: who they lead to, and one opened with the item already in it. */

/** SteamID64 = the link's `partner` number + this. */
const STEAM_ID64_OFFSET = BigInt('76561197960265728');

/** The account number in a trade link, null when it is not Steam's own trade page. */
export function tradePartner(link: string | null | undefined): string | null {
  try {
    const u = new URL(link ?? '');
    if (u.origin !== 'https://steamcommunity.com' || !u.pathname.startsWith('/tradeoffer/new')) return null;
    const partner = u.searchParams.get('partner') ?? '';
    return /^\d{1,10}$/.test(partner) ? partner : null;
  } catch {
    return null;
  }
}

export function partnerSteamId(link: string | null | undefined): string | null {
  const partner = tradePartner(link);
  return partner && (BigInt(partner) + STEAM_ID64_OFFSET).toString();
}

/** Steam opens its trade page with this CS2 item already on the seller's side. */
export function tradeLinkWith(link: string, asset: string): string {
  const u = new URL(link);
  u.searchParams.set('for_item', `730_2_${asset}`);
  return u.toString();
}
