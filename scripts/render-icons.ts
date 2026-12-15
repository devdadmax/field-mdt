/**
 * Renders the PNG app icons from public/icons/icon.svg. The PNGs are
 * committed; rerun this only when the SVG changes:
 *   node scripts/render-icons.ts
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';

const dir = resolve(import.meta.dirname, '../public/icons');
const svg = await readFile(resolve(dir, 'icon.svg'), 'utf8');
const browser = await chromium.launch();
const page = await browser.newPage();

const targets = [
  { file: 'icon-192.png', size: 192, padding: 0 },
  { file: 'icon-512.png', size: 512, padding: 0 },
  // Maskable icons need their content inside the central safe zone.
  { file: 'icon-maskable-512.png', size: 512, padding: 64 },
];

for (const { file, size, padding } of targets) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<html><body style="margin:0;background:#000;display:grid;place-items:center;width:${size}px;height:${size}px">
       <div style="width:${size - padding * 2}px;height:${size - padding * 2}px">${svg.replace('<svg ', '<svg width="100%" height="100%" ')}</div>
     </body></html>`,
  );
  await page.screenshot({ path: resolve(dir, file), omitBackground: false });
}
await browser.close();
