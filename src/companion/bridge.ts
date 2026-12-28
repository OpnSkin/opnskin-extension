/**
 * Main-world bridge (declared with `"world": "MAIN"` in the manifest).
 *
 * Content scripts live in an isolated world and can't read Steam's page
 * globals (g_ActiveInventory, UserYou, rgItem on DOM nodes). This script runs
 * in the page itself, answers read-only questions over window.postMessage,
 * and never touches Steam's state. It adds no listeners to Steam objects and
 * makes no network requests.
 */

interface BridgeItem {
  assetid: string;
  appid: number;
  contextid: string;
  classid: string;
  instanceid: string;
  name: string;
  marketable: boolean;
  tradable: boolean;
  tradableAfter: string | null;
  float: number | null;
  paintSeed: number | null;
  inspectLink: string | null;
}

interface BridgeRequest {
  type: 'OPNSKIN_CP_REQ';
  id: number;
  kind: 'inventory' | 'trade' | 'market';
}

(() => {
  if ((window as any).__opnskinCompanionBridge) return;
  (window as any).__opnskinCompanionBridge = true;

  const w = window as any;

  function descOf(asset: any, descriptions: any): any {
    if (asset?.description) return asset.description;
    if (!descriptions) return null;
    const key = `${asset?.classid}_${asset?.instanceid ?? '0'}`;
    return descriptions[key] ?? descriptions[`${asset?.classid}_0`] ?? null;
  }

  /**
   * Steam attaches "asset_properties" (Wear Rating, Pattern Template, …) to
   * the inventory JSON of the account that owns it. Depending on the page
   * script version they end up on the asset itself, on its description, or in
   * a per-inventory map; look in each place, take the first that answers.
   */
  function propsOf(asset: any, desc: any, inv: any): any[] | null {
    const direct = asset?.asset_properties ?? desc?.asset_properties ?? null;
    if (Array.isArray(direct)) return direct;
    const id = String(asset?.assetid ?? asset?.id ?? '');
    const map = inv?.m_rgAssetProperties ?? inv?.rgAssetProperties ?? null;
    const entry = map ? map[id] : null;
    if (Array.isArray(entry)) return entry;
    if (Array.isArray(entry?.asset_properties)) return entry.asset_properties;
    return null;
  }

  function numberProp(props: any[] | null, name: string, key: 'float_value' | 'int_value'): number | null {
    if (!props) return null;
    const hit = props.find((p) => p?.name === name);
    if (!hit) return null;
    const raw = hit[key] ?? hit.float_value ?? hit.int_value;
    const n = typeof raw === 'string' ? Number(raw) : raw;
    return typeof n === 'number' && Number.isFinite(n) ? n : null;
  }

  /**
   * The inspect link with Steam's placeholders filled, as Steam fills them for
   * its own "Inspect in Game..." button. CS2's masked link is
   * "…csgo_econ_action_preview %propid:6%", property 6 being the Item
   * Certificate: the whole item, hex-encoded.
   */
  function inspectLinkOf(asset: any, desc: any, props: any[] | null, owner: string | null, listingId = '0'): string | null {
    const actions = asset?.market_actions ?? desc?.market_actions ?? asset?.actions ?? desc?.actions;
    const template = Array.isArray(actions)
      ? actions.find((a: any) => typeof a?.link === 'string' && a.link.includes('csgo_econ_action_preview'))?.link
      : null;
    if (!template) {
      // No action on the item (a page that drops them): CS2's own template.
      const cert = props?.find((p) => Number(p?.propertyid) === 6)?.string_value;
      return appidOf(asset, desc) === 730 && typeof cert === 'string' && cert ? `steam://run/730//+csgo_econ_action_preview%20${cert}` : null;
    }
    let link = String(template)
      .replace('%assetid%', String(asset?.assetid ?? asset?.id ?? ''))
      .replace('%listingid%', listingId)
      .replace('%owner_steamid%', owner ?? '');
    link = link.replace(/%propid:(\d+)%/g, (whole, id) => {
      const prop = props?.find((p) => Number(p?.propertyid) === Number(id));
      const value = prop?.string_value ?? prop?.int_value ?? prop?.float_value;
      return value === undefined || value === null ? whole : String(value);
    });
    return link;
  }

  function appidOf(asset: any, desc: any): number {
    return Number(asset?.appid ?? desc?.appid ?? 0);
  }

  function toItem(asset: any, desc: any, appid: number, contextid: string, inv: any = null, owner: string | null = null): BridgeItem | null {
    const assetid = String(asset?.assetid ?? asset?.id ?? '');
    if (!assetid) return null;
    const name = String(desc?.market_hash_name ?? asset?.market_hash_name ?? '');
    const tradable = !!(desc?.tradable ?? asset?.tradable);
    const expiration = desc?.cache_expiration ?? asset?.cache_expiration ?? null;
    const props = propsOf(asset, desc, inv);
    return {
      assetid,
      appid,
      contextid,
      classid: String(asset?.classid ?? desc?.classid ?? ''),
      instanceid: String(asset?.instanceid ?? desc?.instanceid ?? '0'),
      name,
      marketable: !!(desc?.marketable ?? asset?.marketable),
      tradable,
      tradableAfter: !tradable && typeof expiration === 'string' && expiration ? expiration : null,
      float: numberProp(props, 'Wear Rating', 'float_value'),
      paintSeed: numberProp(props, 'Pattern Template', 'int_value'),
      inspectLink: appid === 730 ? inspectLinkOf(asset, desc, props, owner) : null,
    };
  }

  const STEAM_ID64 = /^7656119\d{10}$/;

  function ownerSteamId(inv: any): string | null {
    const candidates = [inv?.m_owner?.strSteamId, inv?.owner?.strSteamId, inv?.m_steamid, w.g_ActiveUser?.strSteamId, w.g_steamID];
    for (const c of candidates) if (typeof c === 'string' && STEAM_ID64.test(c)) return c;
    return null;
  }

  /**
   * Whether the signed-in user is looking at their own inventory. g_steamID
   * is the visitor (false when signed out); the owner is taken from the
   * inventory or the profile only, never from the visitor.
   */
  function isOwnInventory(inv: any): boolean {
    const me = w.g_steamID;
    if (typeof me !== 'string' || !STEAM_ID64.test(me)) return false;
    const owner = inv?.m_owner?.strSteamId ?? inv?.owner?.strSteamId ?? inv?.m_steamid ?? w.g_ActiveUser?.strSteamId;
    return owner === me;
  }

  /** Inventory page: g_ActiveInventory is the CInventory the user is looking at. */
  function readInventory() {
    const inv = w.g_ActiveInventory;
    if (!inv) return { appid: 0, contextid: '', steamId: null, isOwn: false, items: [], fullyLoaded: false, total: 0 };
    const appid = Number(inv.m_appid ?? inv.appid ?? 0);
    const contextid = String(inv.m_contextid ?? inv.contextid ?? '2');
    const items: BridgeItem[] = [];
    const owner = ownerSteamId(inv);

    const assets = inv.m_rgAssets ?? inv.rgInventory ?? null;
    if (assets) {
      for (const key of Object.keys(assets)) {
        const asset = assets[key];
        const item = toItem(asset, descOf(asset, inv.m_rgDescriptions), appid, contextid, inv, owner);
        if (item) items.push(item);
      }
    }

    // Child inventories (Steam splits some contexts) expose the same shape.
    const children = inv.m_rgChildInventories;
    if (children) {
      for (const key of Object.keys(children)) {
        const child = children[key];
        const childAssets = child?.m_rgAssets;
        if (!childAssets) continue;
        for (const k of Object.keys(childAssets)) {
          const asset = childAssets[k];
          const item = toItem(asset, descOf(asset, child.m_rgDescriptions), appid, contextid, child, owner);
          if (item) items.push(item);
        }
      }
    }

    return {
      appid,
      contextid,
      steamId: owner,
      isOwn: isOwnInventory(inv),
      items,
      fullyLoaded: !!(inv.m_bFullyLoaded ?? inv.bFullyLoaded),
      total: Number(inv.m_cItems ?? inv.m_cPages ?? items.length) || items.length,
    };
  }

  /**
   * Trade pages (new offer and offer view): the items placed in the trade are
   * DOM nodes carrying `rgItem`. Reading them is the most robust path across
   * both pages; g_rgCurrentTradeStatus is the fallback.
   */
  function readSide(selector: string, owner: string | null): BridgeItem[] {
    const out: BridgeItem[] = [];
    const seen = new Set<string>();
    document.querySelectorAll(`${selector} .item`).forEach((el) => {
      const rgItem = (el as any).rgItem;
      if (!rgItem) return;
      const appid = Number(rgItem.appid ?? 0);
      const contextid = String(rgItem.contextid ?? '2');
      const item = toItem(rgItem, rgItem, appid, contextid, null, owner);
      if (!item || seen.has(item.assetid)) return;
      seen.add(item.assetid);
      out.push(item);
    });
    return out;
  }

  function readTradeFromStatus(): { me: BridgeItem[]; them: BridgeItem[] } | null {
    const status = w.g_rgCurrentTradeStatus;
    if (!status?.me || !status?.them) return null;
    const resolve = (user: any, assets: any[]): BridgeItem[] => {
      const owner = partySteamId(user);
      const out: BridgeItem[] = [];
      for (const a of assets ?? []) {
        let found: any = null;
        try {
          found = user?.findAsset?.(a.appid, a.contextid, a.assetid);
        } catch {
          found = null;
        }
        const item = toItem(
          { ...a, ...(found ?? {}) },
          found ?? null,
          Number(a.appid),
          String(a.contextid),
          null,
          owner,
        );
        if (item) out.push(item);
      }
      return out;
    };
    return {
      me: resolve(w.UserYou, status.me.assets),
      them: resolve(w.UserThem, status.them.assets),
    };
  }

  function partySteamId(user: any): string | null {
    const c = user?.strSteamId ?? user?.steamid ?? null;
    return typeof c === 'string' && STEAM_ID64.test(c) ? c : null;
  }

  function readTrade() {
    let me = readSide('#your_slots', partySteamId(w.UserYou));
    let them = readSide('#their_slots', partySteamId(w.UserThem));
    if (me.length === 0 && them.length === 0) {
      const fromStatus = readTradeFromStatus();
      if (fromStatus) {
        me = fromStatus.me;
        them = fromStatus.them;
      }
    }
    return { me, them, mySteamId: partySteamId(w.UserYou) ?? partySteamId(w.g_ActiveUser), theirSteamId: partySteamId(w.UserThem) };
  }

  const LISTING_IMAGE_RE = /market_listings\/[^/]+\/730\/(\d+)\//;

  /** The `listing` prop of the React component that rendered this node. */
  function reactListing(el: Element, listingId: string): any {
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    let fiber = key ? (el as any)[key] : null;
    for (let i = 0; fiber && i < 25; i++, fiber = fiber.return) {
      const listing = fiber.memoizedProps?.listing;
      if (listing && String(listing.listingid) === listingId) return listing;
    }
    return null;
  }

  /**
   * Market listing page: the inspect link of every CS2 listing shown.
   *
   * The classic page keeps them in g_rgListingInfo (listing -> asset) and
   * g_rgAssets (description and properties) and merges each new page in. The
   * market beta is a React app: each card's image is named after its listing,
   * and the component that drew it holds the listing, asset properties and
   * description included.
   */
  function readMarket() {
    const listings: Array<{ listingId: string; inspectLink: string | null; name: string | null }> = [];
    const info = w.g_rgListingInfo;
    if (info) {
      for (const listingId of Object.keys(info)) {
        const ref = info[listingId]?.asset;
        if (!ref || Number(ref.appid) !== 730) continue;
        const full = w.g_rgAssets?.[ref.appid]?.[ref.contextid]?.[ref.id] ?? null;
        const asset = { ...(full ?? {}), ...ref };
        listings.push({ listingId, inspectLink: inspectLinkOf(asset, full, propsOf(asset, full, null), null, listingId), name: full?.market_name ?? null });
      }
      return { listings };
    }
    const seen = new Set<string>();
    document.querySelectorAll('[style*="market_listings/"]').forEach((el) => {
      const listingId = LISTING_IMAGE_RE.exec(el.getAttribute('style') ?? '')?.[1];
      if (!listingId || seen.has(listingId)) return;
      seen.add(listingId);
      const listing = reactListing(el, listingId);
      if (!listing?.asset) return;
      const props = propsOf(listing.asset, listing.description, null);
      listings.push({ listingId, inspectLink: inspectLinkOf(listing.asset, listing.description, props, null, listingId), name: listing.description?.market_name ?? null });
    });
    return { listings };
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const req = event.data as BridgeRequest | undefined;
    if (!req || req.type !== 'OPNSKIN_CP_REQ') return;
    let data: unknown = null;
    try {
      data = req.kind === 'inventory' ? readInventory() : req.kind === 'market' ? readMarket() : readTrade();
    } catch (err) {
      data = { error: String(err) };
    }
    window.postMessage({ type: 'OPNSKIN_CP_RES', id: req.id, data }, '*');
  });
})();
