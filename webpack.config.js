const path = require('path');
const webpack = require('webpack');
const CopyPlugin = require('copy-webpack-plugin');
const TerserPlugin = require('terser-webpack-plugin');

module.exports = (env, argv) => {
  const isProd = argv.mode === 'production';

  return {
    entry: {
      background: './src/background.ts',
      'content/steam-trade': './src/content/steam-trade.ts',
      'content/steam-trade-page': './src/content/steam-trade-page.ts',
      'content/steam-offers': './src/content/steam-offers.ts',
      'content/steam-accept': './src/content/steam-accept.ts',
      'content/steam-accept-page': './src/content/steam-accept-page.ts',
      'content/steam-sent': './src/content/steam-sent.ts',
      'content/steam-sent-page': './src/content/steam-sent-page.ts',
      'content/opnskin-site': './src/content/opnskin-site.ts',
      'sidepanel/sidepanel': './src/sidepanel/sidepanel.tsx',
      'content/companion-bridge': './src/companion/bridge.ts',
      'content/companion-inventory': './src/companion/inventory.ts',
      'content/companion-market': './src/companion/market.ts',
      'content/companion-trade': './src/companion/trade.ts',
      'content/companion-offers': './src/companion/offers.ts',
      'content/companion-profile': './src/companion/profile.ts',
      'viewer/frame': './src/viewer/frame.ts',
    },
    output: {
      path: path.resolve(__dirname, 'dist'),
      filename: '[name].js',
      clean: true,
    },
    module: {
      rules: [
        {
          test: /\.tsx?$/,
          use: 'ts-loader',
          exclude: /node_modules/,
        },
      ],
    },
    resolve: {
      extensions: ['.tsx', '.ts', '.js'],
    },
    plugins: [
      new webpack.DefinePlugin({
        'process.env.SENTRY_DSN': JSON.stringify(process.env.SENTRY_DSN || ''),
        'process.env.NODE_ENV': JSON.stringify(isProd ? 'production' : 'development'),
      }),
      new CopyPlugin({
        patterns: [
          {
            from: 'manifest.json',
            to: 'manifest.json',
            transform: isProd ? (content) => {
              const manifest = JSON.parse(content.toString());
              // Strip localhost for Chrome Web Store
              manifest.host_permissions = manifest.host_permissions.filter(
                (p) => !p.includes('localhost')
              );
              manifest.content_scripts = manifest.content_scripts.map((cs) => ({
                ...cs,
                matches: cs.matches.filter((m) => !m.includes('localhost')),
              })).filter((cs) => cs.matches.length > 0);
              manifest.externally_connectable.matches =
                manifest.externally_connectable.matches.filter(
                  (m) => !m.includes('localhost')
                );
              return JSON.stringify(manifest, null, 2);
            } : undefined,
          },
          { from: 'LICENSE', to: 'LICENSE.txt', toType: 'file' },
          { from: 'THIRD-PARTY.md', to: 'THIRD-PARTY.md' },
          { from: 'icons', to: 'icons', noErrorOnMissing: true },
          { from: '_locales', to: '_locales', noErrorOnMissing: true },
          { from: 'src/sidepanel/sidepanel.html', to: 'sidepanel/sidepanel.html' },
          { from: 'src/sidepanel/sidepanel.css', to: 'sidepanel/sidepanel.css' },
          { from: 'src/sidepanel/fonts', to: 'sidepanel/fonts' },
          { from: 'src/viewer/frame.html', to: 'viewer/frame.html' },
        ],
      }),
    ],
    optimization: {
      minimize: isProd,
      minimizer: [
        new TerserPlugin({
          terserOptions: {
            compress: {
              pure_funcs: ['console.log', 'console.info', 'console.debug', 'console.trace'],
            },
          },
        }),
      ],
    },
    devtool: isProd ? false : 'cheap-module-source-map',
  };
};
