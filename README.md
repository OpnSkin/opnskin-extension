# OpnSkin browser extension

Source code of the [OpnSkin](https://opnskin.com) extension for Chrome and Firefox. It shows what your CS2, Dota 2, Rust and TF2 items are worth on Steam, lets you sell them from a side panel, and follows your OpnSkin trades until you are paid.

It runs next to your Steam session, so you should be able to check what it does. That is why the code is here.

## What it can access, and why

| Permission | Used for |
|---|---|
| `steamcommunity.com` | Showing prices on inventory, Market, trade offer and profile pages; reading your inventory; filling in the trades of your OpnSkin sales |
| `api.steampowered.com` | Reading the state of your trade offers and your trade history |
| `login.steampowered.com` | Letting Steam renew your session, which expires every 24 hours |
| `opnskin.com` | Your OpnSkin account, listings and trades; item prices |
| `cookies` | Reading the Steam session in your browser to call Steam. Cookies and Steam tokens are never sent to OpnSkin |
| `storage` | Settings, cached prices, the trades being followed |
| `alarms` | Checking trades every 3 minutes |
| `scripting` | Letting an OpnSkin tab already open detect the extension after installation |
| `sidePanel` | The panel |

Asked for only when you use the feature:

| Optional permission | Used for |
|---|---|
| `notifications` | Trade notifications |
| `csfloat.com`, `api.dmarket.com`, `trading-api.skins.com`, `api.white.market` | Listing your CS2 items on these sites with your own API keys |
| `store.steampowered.com` | Reading the Steam token there if Steam refuses the usual one |

## What it does on your behalf

- **On OpnSkin sales**, it fills in the Steam trade for the seller and accepts it for the buyer who asked for it on OpnSkin. It accepts an offer only when it comes from the seller, holds the item bought and asks for nothing in return (`src/steam/accept-check.ts`). The seller sends the offer and confirms it in the Steam app.
- **It cancels a Steam offer** you sent for an OpnSkin sale when that sale is over, so that the item does not leave for nothing.
- **It takes a listing down** when its item leaves in another trade or sells on another site. This can be switched off.
- **It saves your trade link** on your OpnSkin account when it is missing or has changed. This can be switched off.

It cannot deposit or withdraw money, on OpnSkin or on any other site.

## What OpnSkin receives

- **Without an account:** the items to price, and the public SteamIDs and item ids shown on the Steam page.
- **Signed in:** your inventory and its Steam history (items and dates, never who you traded with), the state of your OpnSkin trades, whether Steam holds or blocks your trades, and that you use the extension.
- **If you list on other sites:** which items went there and where they sold. Never your API keys.

Your API keys for other sites are encrypted in the browser and sent only to the site they belong to (`src/markets/keys.ts`). Error reports go to Sentry, with tokens and keys removed (`src/utils/sentry.ts`). Full details: [DATA.md](DATA.md) for what is read, sent and kept, [openapi.json](openapi.json) for every call and field ([open it in Swagger](https://petstore.swagger.io/?url=https://raw.githubusercontent.com/OpnSkin/opnskin-extension/main/openapi.json)), and the [privacy policy](https://opnskin.com/privacy).

## Build it

Needs Node.js 22.

```bash
npm ci
npm run typecheck
npm test
npm run build
```

To load it, open `chrome://extensions`, turn on Developer mode, choose **Load unpacked** and pick `dist/`. It talks to the real opnskin.com. `npm run dev` builds for a local site on `http://localhost:3000` instead.

### Compare it with the store version

The build is reproducible: check out the version you have installed, build it, and compare `dist/` with the installed files. The stores add their own signature files (`_metadata/`, `META-INF/`), and Chrome adds an `update_url` line to `manifest.json`.

Last check: on 1 January 2027, version 3.2.12 downloaded from the Chrome Web Store and from Firefox Add-ons was identical to this code, apart from those additions.

## Where things are

| Folder | Contents |
|---|---|
| `src/background.ts` | The service worker: a check every 3 minutes, and messages from the pages |
| `src/steam/` | Steam session, trade offers, trade history, cancelling, checks before payment |
| `src/content/` | Scripts on Steam trade pages and on opnskin.com |
| `src/companion/` | Prices shown on Steam pages |
| `src/sidepanel/` | The side panel (Preact) |
| `src/markets/` | CSFloat, DMarket, Skins.com, White.Market |
| `src/core/` | Prices, settings, inventory value, automatic delisting |
| `src/api/` | Calls to opnskin.com |

## Contributing

Bug reports and questions are welcome in the issues. Code contributions are not accepted for now: see [CONTRIBUTING.md](CONTRIBUTING.md). For a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Licence

[GNU GPL v3](LICENSE). Fonts, libraries, names and logos: [THIRD-PARTY.md](THIRD-PARTY.md).
