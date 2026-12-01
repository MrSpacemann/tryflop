// Contact sheets: many screenshots in one labelled image, so the owner can look at every screen at once.
//
//   node e2e/contact-sheet.mjs                 every e2e/out/NN-*.png from drive.mjs (live / states)
//   node e2e/contact-sheet.mjs before-after    the gallery's "before" and "after" runs side by side at
//                                              390 px → e2e/out/contact-sheet-before-after-<n>.png
//   node e2e/contact-sheet.mjs widths [label]  one gallery run (default "after") at 360, 390, 768 and
//                                              1280 px → e2e/out/contact-sheet-widths-<n>.png
//
// A sheet holds at most 10 rows and stays under 16,000 px tall (Chrome's screenshot limit), so long
// runs are split into numbered sheets.
import { chromium } from 'playwright-core';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FIXTURES } from './gallery/fixtures.mjs';

const OUT = fileURLToPath(new URL('./out/', import.meta.url));
const [mode = 'states', labelArg] = process.argv.slice(2);
const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
const STYLE = `body{margin:0;padding:24px;background:#e9e9e4;font:600 15px system-ui,sans-serif;color:#1c1d1f}
h1{font-size:22px;margin:0 0 16px}
figure{margin:0;background:#fff;border:1px solid #ccc;border-radius:10px;overflow:hidden}
figcaption{padding:8px 10px;border-bottom:1px solid #ddd}
img{display:block}
.row{margin:0 0 22px}
.row>h2{font-size:15px;margin:0 0 8px}
.cells{display:flex;gap:16px;align-items:flex-start}
.missing{padding:24px;color:#777;font-weight:400}`;
const escape = (s) => String(s).replace(/[<>&"]/g, '');
const png = (file) => readFileSync(file);
/** A PNG's pixel size, from its IHDR chunk. */
const size = (buf) => ({ width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) });

async function shoot(browser, html, file, width) {
  const page = `${file.replace(/\.png$/, '')}.html`;
  writeFileSync(page, html);
  const tab = await browser.newPage({ viewport: { width, height: 1000 } });
  await tab.goto(`file://${page}`);
  await tab.screenshot({ path: file, fullPage: true });
  await tab.close();
}

/** Rows of [caption, cells]; each cell {label, file|null, scale}. Split into sheets by row count and height. */
async function sheets(title, rows, base, width) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const groups = [];
  let group = [];
  let height = 80;
  for (const row of rows) {
    const rowHeight = 60 + Math.max(...row.cells.map((c) => (c.file ? size(png(c.file)).height * c.scale : 60)));
    if (group.length && (group.length === 10 || height + rowHeight > 15_500)) { groups.push(group); group = []; height = 80; }
    group.push(row);
    height += rowHeight;
  }
  if (group.length) groups.push(group);
  const files = [];
  for (const [i, g] of groups.entries()) {
    const body = g.map((row) => `<section class="row"><h2>${escape(row.caption)}</h2><div class="cells">${row.cells.map((c) => {
      if (!c.file) return `<figure><figcaption>${escape(c.label)}</figcaption><p class="missing">not taken</p></figure>`;
      const { width: w } = size(png(c.file));
      return `<figure><figcaption>${escape(c.label)}</figcaption><img width="${Math.round(w * c.scale)}" src="data:image/png;base64,${png(c.file).toString('base64')}"></figure>`;
    }).join('')}</div></section>`).join('');
    const file = `${OUT}${base}-${i + 1}.png`;
    await shoot(browser, `<!doctype html><meta charset="utf-8"><style>${STYLE}</style><h1>${escape(title)} (${i + 1} of ${groups.length}, ${stamp} UTC)</h1>${body}`, file, width);
    files.push(file);
  }
  await browser.close();
  return files;
}

const galleryFile = (label, dir, name) => {
  const file = `${OUT}gallery/${label}/${dir}/${name}.png`;
  return existsSync(file) ? file : null;
};

if (mode === 'before-after') {
  const rows = FIXTURES
    .map((f) => ({ caption: f.name, cells: [{ label: 'before', file: galleryFile('before', '390', f.name), scale: 1 }, { label: 'after', file: galleryFile('after', '390', f.name), scale: 1 }] }))
    .filter((row) => row.cells.some((c) => c.file));
  const files = await sheets('Agent app: before and after, every screen at 390 px', rows, 'contact-sheet-before-after', 900);
  console.log(`before/after: ${rows.length} screens → ${files.join(', ')}`);
} else if (mode === 'widths') {
  const label = labelArg ?? 'after';
  const rows = FIXTURES
    .map((f) => ({ caption: f.name, cells: ['360', '390', '768', '1280'].map((w) => ({ label: `${w} px`, file: galleryFile(label, w, f.name), scale: 0.5 })) }))
    .filter((row) => row.cells.some((c) => c.file));
  const files = await sheets(`Agent app (${label}): every screen at 360, 390, 768 and 1280 px (half size)`, rows, `contact-sheet-widths-${label}`, 1500);
  console.log(`widths: ${rows.length} screens → ${files.join(', ')}`);
} else {
  // drive.mjs screenshots (e2e/out/NN-*.png), one labelled grid, as before.
  const shots = readdirSync(OUT).filter((f) => /^\d\d-.*\.png$/.test(f)).sort();
  const cell = (f) => {
    const data = readFileSync(`${OUT}${f}`).toString('base64');
    const caption = f.replace(/\.png$/, '').replace(/^(\d\d)-/, '$1 ').replace(/-/g, ' ');
    return `<figure><figcaption>${escape(caption)}</figcaption><img src="data:image/png;base64,${data}"></figure>`;
  };
  const html = `<!doctype html><meta charset="utf-8"><style>${STYLE}
main{display:grid;grid-template-columns:repeat(4,1fr);gap:18px;align-items:start}
main img{width:100%}</style><h1>Flop agent app: every screen (devnet, ${stamp} UTC)</h1><main>${shots.map(cell).join('')}</main>`;
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  await shoot(browser, html, `${OUT}contact-sheet.png`, 1800);
  await browser.close();
  console.log(`contact sheet: ${shots.length} screenshots → ${OUT}contact-sheet.png`);
}
