#!/usr/bin/env node
/**
 * Create a ZIP of the extension SOURCE for AMO (Firefox) submission.
 * AMO requires the unminified source whenever a bundler/minifier is used.
 *
 * Output: source-code.zip — contains everything needed to reproduce the
 * submitted build via `npm install && npm run build:icons && npm run build`.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createWriteStream } from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const outZip = path.join(root, 'opnskin-extension-source.zip');

// Only what rebuilds the extension. Name a file here to add it,
// never a folder that also holds something else.
const INCLUDE_DIRS = ['src', '_locales', 'icons'];
const INCLUDE_FILES = [
  'manifest.json',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'webpack.config.js',
  'SOURCE_BUILD.md',
  'LICENSE',
  'THIRD-PARTY.md',
  'scripts/build-icons.mjs',
  'scripts/zip-for-store.mjs',
];

async function main() {
  let archiver;
  try {
    archiver = (await import('archiver')).default;
  } catch {
    console.error('Install archiver: npm install archiver --save-dev');
    process.exit(1);
  }

  // Remove stale zip so the timestamp is honest.
  if (fs.existsSync(outZip)) fs.unlinkSync(outZip);

  const output = createWriteStream(outZip);
  const archive = archiver('zip', { zlib: { level: 9 } });

  output.on('close', () =>
    console.log(`Created ${outZip} (${archive.pointer()} bytes)`)
  );
  archive.on('warning', (err) => {
    if (err.code === 'ENOENT') console.warn(err);
    else throw err;
  });
  archive.on('error', (err) => {
    console.error(err);
    process.exit(1);
  });
  archive.pipe(output);

  for (const dir of INCLUDE_DIRS) {
    const abs = path.join(root, dir);
    if (!fs.existsSync(abs)) {
      console.warn(`skip missing dir: ${dir}`);
      continue;
    }
    archive.directory(abs, dir);
  }

  for (const file of INCLUDE_FILES) {
    const abs = path.join(root, file);
    if (!fs.existsSync(abs)) {
      console.warn(`skip missing file: ${file}`);
      continue;
    }
    archive.file(abs, { name: file });
  }

  await archive.finalize();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
