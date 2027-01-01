# Steam data: what the extension reads, sends and keeps

This page describes version 3.2.12. Every call to opnskin.com, field by field, is in [openapi.json](openapi.json). A test fails when the code calls an address missing from that file.

## The short version

- Your Steam cookies and Steam token go to Steam only. OpnSkin never receives them.
- The extension never sees your Steam password or your Steam Guard codes.
- Without an OpnSkin account, it sends no inventory. It asks for prices, and for public facts about the traders and items on the page.
- With an account, OpnSkin receives your inventory, the items that came in or left, and the state of your OpnSkin trades.

## Signing in

When you click "Continue as ...", the extension opens Steam's OpenID login in the background and confirms it for you, only on that click. OpnSkin receives Steam's signed answer: your SteamID. If Steam needs you (signed out, another account), a small Steam window opens. The code is in `src/steam/opnskin-login.ts`.

## What it reads on Steam

| What | Where | Why | Sent to OpnSkin |
|---|---|---|---|
| Session cookie `steamLoginSecure` | Browser cookies | To know which account is signed in, and to get the token below | Your SteamID only |
| Cookie `sessionid` | Browser cookies | Steam asks for it to cancel an offer or read the inventory history | No |
| Cookie `timezoneOffset` | Browser cookies | To date the inventory history correctly | No |
| Steam token | The `steamLoginSecure` cookie, or the Steam store page if you allow it | To read your trade offers and trade history | No |
| Your trade offers and trade history | `api.steampowered.com` | To follow your OpnSkin trades, and to notice an item on sale that has left | Only what concerns an OpnSkin trade |
| Your inventory | `steamcommunity.com` | Prices, selling, value curve | Yes, signed in |
| Your inventory history | `steamcommunity.com` | Value curve | Item names, dates and quantities, signed in. Never who you traded with |
| Your trade link | Your Steam privacy settings | Buyers and sellers need it to trade | Yes, signed in. Can be switched off |
| Steam's trade page | `steamcommunity.com/tradeoffer/new` | To know whether Steam holds or blocks your trades | The number of days, or Steam's error message |
| Other people's inventories and offers | The Steam page you have open | To show prices, floats and who the trader is | Their public SteamID and item ids, never linked to your account by the extension |

It does not read your Steam messages, friends, wallet or purchases.

## What it does on Steam

It fills in, accepts and cancels trade offers for OpnSkin trades only. The rules for accepting are in `src/steam/accept-check.ts`, the rules for cancelling in `src/steam/auto-cancel.ts` and `src/steam/confirm-sent.ts`.

## What stays in your browser

| What | Where | Until |
|---|---|---|
| Steam token | Session memory, never on disk | 30 minutes, or the browser closes |
| API keys for other sites | The extension's database, encrypted | You disconnect the site or remove the extension |
| Settings | Browser sync storage | You remove the extension |
| Prices, value curve, trades followed, activity log | Local storage | Replaced over time, erased with the extension |

## What OpnSkin keeps

| What | How long |
|---|---|
| Last inventory synced to sell | Until the next sync replaces it |
| Value curve, items in and out, your notes | About 90 days. The last known content of the inventory stays |
| Trade facts (offer, trade and item ids) | With the transaction, as the law requires |
| Steam trade block (reason and message) | Until Steam lifts it |
| Items listed on other sites | While the account exists |
| First and last use, extension version | While the account exists |

To get or erase your data, write to privacy@opnskin.com. See the [privacy policy](https://opnskin.com/privacy).

OpnSkin's servers also read public Steam inventories themselves: to check that an item sold has left the seller, and to keep the value curve going when your browser is closed. They use only a SteamID, never your session. Some of these reads go through data providers, SteamWebAPI and SteamApis.

## Who else receives something

- **Sentry** (error reports, servers in Germany): the error, the extension version, the browser, and the OpnSkin transaction or Steam offer id when there is one. An error message can hold your SteamID. Tokens and API keys are removed first (`src/utils/sentry.ts`).
- **CSFloat, DMarket, Skins.com, White.Market:** only if you connect them, with your own API key. The items you list there and their prices.
- **viewer.opnskin.com:** the inspect link of a CS2 skin, when you click "View in 3D".

No advertising and no analytics tool is included in the extension.

## Check it yourself

1. Open your browser's extensions page, turn on Developer mode, and open the extension's service worker.
2. In its Network tab, watch every request it makes and what it contains.
3. Compare the installed files with a build of this code: see [the README](README.md#compare-it-with-the-store-version).
