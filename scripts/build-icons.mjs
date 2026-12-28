#!/usr/bin/env node
/**
 * Build extension icons (16, 48, 128) for Chrome Web Store.
 * - If icons/source.png exists: resizes it to 16, 48, 128.
 * - Otherwise: creates a simple placeholder (orange square) so the manifest is valid.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const iconsDir = path.join(root, 'icons');
const sourceCandidates = [
  path.join(iconsDir, 'source.png'),
  path.join(iconsDir, 'source.ico'),
  path.join(root, '..', 'web', 'public', 'favicon.ico'),
];

async function main() {
  const sharp = (await import('sharp')).default;
  const sizes = [16, 48, 128];

  let input = null;
  const sourcePath = sourceCandidates.find((p) => fs.existsSync(p));
  if (sourcePath) {
    const ext = path.extname(sourcePath).toLowerCase();
    if (ext === '.ico') {
      try {
        const { sharpsFromIco } = await import('sharp-ico');
        const sharps = sharpsFromIco(sourcePath);
        if (sharps.length) {
          input = sharps[0];
          console.log('Using', path.basename(sourcePath), '(ICO)');
        }
      } catch (e) {
        console.warn('ICO parse failed:', e.message, '- using placeholder');
      }
    } else {
      input = sharp(sourcePath);
      console.log('Using', path.basename(sourcePath));
    }
  }
  if (!input) {
    // Placeholder: 128x128 orange square (OPNSKIN-style)
    input = sharp({
      create: { width: 128, height: 128, channels: 4, background: { r: 237, g: 112, b: 45, alpha: 1 } },
    });
    console.log('Using placeholder icon');
  }

  if (!fs.existsSync(iconsDir)) fs.mkdirSync(iconsDir, { recursive: true });

  for (const size of sizes) {
    const outPath = path.join(iconsDir, `icon${size}.png`);
    await input.clone().resize(size, size).png().toFile(outPath);
    console.log(`Wrote ${outPath}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
