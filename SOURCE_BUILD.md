# OpnSkin extension — source & build instructions (for Mozilla AMO review)

The submitted package contains webpack-bundled, minified JavaScript. These are
the reproducible instructions to rebuild the exact submitted artifact from
source.

## Environment

- Node.js 20.x or 22.x (verified: the package rebuilt from this source zip with v22.23.2 is byte-identical to the submitted `dist/`)
- npm 10.x
- OS: Linux/macOS/Windows (no native deps)

## Source

This folder is fully self-contained. It does **not**
depend on anything outside it; its runtime dependencies are `preact` and
`@sentry/browser`. You can build it standalone.

## Build steps

```bash
npm ci
npm run build        # webpack --mode production  -> dist/*.js, dist/manifest.json
```

The reviewable output is the `dist/` directory. The store package is simply
`dist/` zipped:

```bash
npm run zip          # -> opnskin-extension.zip (contents == dist/)
```

## Notes for the reviewer

- `manifest.json` is Manifest V3. The `background` key intentionally declares
  **both** `service_worker` (Chrome) and `scripts` (Firefox MV3); each browser
  uses the relevant one.
- No code is fetched or eval'd at runtime; all logic ships in the bundle.
- Network calls go to the OpnSkin API (`https://opnskin.com`), Steam
  (`steamcommunity.com`, `api.steampowered.com`, and `login.steampowered.com`
  for the Steam session renewal Steam itself redirects through), error reports
  to Sentry, and, only if the user connects them with their own API keys,
  `csfloat.com`, `api.dmarket.com`, `trading-api.skins.com` and
  `api.white.market`; `store.steampowered.com` is an optional
  fallback for reading the Steam token.
- Version of this submission: see `version` in `manifest.json`.
