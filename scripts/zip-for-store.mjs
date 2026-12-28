#!/usr/bin/env node
/**
 * Create a ZIP of the extension for Chrome Web Store upload.
 * Run after: npm run build && npm run build:icons
 * Output: dist-opnskin-extension.zip (contents = manifest.json, *.js, icons/)
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createWriteStream } from 'fs';
import { Readable } from 'stream';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const distDir = path.join(root, 'dist');
const outZip = path.join(root, 'opnskin-extension.zip');

// Simple ZIP creation without external deps: use Node's built-in (Node 18.15+ has no built-in zip).
// Use archiver or yazl, or child_process to run zip/7z. Prefer archiver for cross-platform.
async function main() {
  let archiver;
  try {
    archiver = (await import('archiver')).default;
  } catch {
    console.error('Install archiver: npm install archiver --save-dev');
    process.exit(1);
  }

  if (!fs.existsSync(distDir)) {
    console.error('Run npm run build first');
    process.exit(1);
  }

  if (!fs.existsSync(path.join(distDir, 'icons', 'icon128.png'))) {
    console.error('Run npm run build:icons then npm run build first');
    process.exit(1);
  }

  const output = createWriteStream(outZip);
  const archive = archiver('zip', { zlib: { level: 9 } });

  output.on('close', () => console.log(`Created ${outZip} (${archive.pointer()} bytes)`));
  archive.on('error', (err) => { console.error(err); process.exit(1); });
  archive.pipe(output);

  archive.directory(distDir, false);
  await archive.finalize();
}

main().catch((e) => { console.error(e); process.exit(1); });
