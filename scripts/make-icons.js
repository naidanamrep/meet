'use strict';
// Membuat ikon PNG dari public/icons/icon.svg. Butuh Playwright (alat pengembang, bukan dependensi aplikasi).
// Pakai: node scripts/make-icons.js
// (PNG yang ada di repo sudah dikecilkan lagi ke palet 256 warna supaya ringan.)
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const dir = path.join(__dirname, '..', 'public', 'icons');
const svg = fs.readFileSync(path.join(dir, 'icon.svg'), 'utf8');
// Versi tanpa sudut membulat (iOS & Android "maskable" membulatkan sendiri) dengan simbol diperkecil ke zona aman.
const fullBleed = svg
  .replace('rx="112"', 'rx="0"')
  .replace(/<rect x="92"[\s\S]*<\/svg>/, (m) => `<g transform="translate(256 256) scale(.78) translate(-256 -256)">${m.replace('</svg>', '')}</g></svg>`);
// Ikon kecil status bar Android: putih di atas transparan.
const badge = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><g fill="#fff"><rect x="40" y="136" width="280" height="240" rx="48"/><path d="M336 220l120-72v216l-120-72z" stroke="#fff" stroke-width="24" stroke-linejoin="round"/></g></svg>`;

const jobs = [
  ['icon-192.png', svg, 192],
  ['icon-512.png', svg, 512],
  ['maskable-512.png', fullBleed, 512],
  ['apple-touch-icon.png', fullBleed, 180],
  ['badge-72.png', badge, 72],
];

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const [file, src, size] of jobs) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${src}`);
    await page.screenshot({ path: path.join(dir, file), omitBackground: true });
    console.log('dibuat', file);
  }
  await browser.close();
})();
