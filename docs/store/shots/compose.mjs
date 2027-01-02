// Store screenshots with captions, the Play feature graphic and the App Store header (LAUNCH.md R2/R3).
//
//   node docs/store/shots/compose.mjs <raw dir> <out dir>
//
// <raw dir>/<platform>/<lang>/<n>.png are the plain screenshots (n = 1..6, the order of captions.json);
// platform is "android" or "ios". Output: <out dir>/<platform>/<lang>/<n>.png, framed on navy with the caption,
// at the size each store wants (Play phone 1080×1920; App Store 6.3" 1206×2622, the slot App Store Connect requires since Dec 2026), plus <out dir>/feature-graphic.png
// (1024×500) and <out dir>/app-store-header-<w>x<h>.png (App Store Connect's custom product page header: no text,
// the sub in the middle, since the store crops it for portrait). Rendered by headless Chrome, so nothing to install.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../../..');
const [rawDir, outDir] = process.argv.slice(2);
if (!rawDir || !outDir) throw new Error('usage: compose.mjs <raw dir> <out dir>');

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const captions = JSON.parse(readFileSync(join(here, '../captions.json'), 'utf8'));
const font = readFileSync(join(root, 'apps/mobile/node_modules/@expo-google-fonts/fredoka/600SemiBold/Fredoka_600SemiBold.ttf')).toString('base64');
const icon = readFileSync(join(root, 'apps/mobile/assets/brand/icon.svg')).toString('base64');
const SIZES = { android: [1080, 1920], ios: [1206, 2622] };
// The status bar is cut off (the emulator shows icons demo mode can't hide); px of the raw screenshot.
const CROP_TOP = { android: 84, ios: 0 };
// ...and its height given back as empty screen, so the app's header doesn't touch the frame (px of the raw screenshot).
const PAD_TOP = { android: 84, ios: 0 };
// The screens' background (theme/palette.js `ground`): the padding, the cover below, and the corners iOS leaves
// transparent (`xcrun simctl io <sim> screenshot --mask=alpha`: the Dynamic Island stays, black).
const GROUND = '#020617';
// Shots covered with the background from this row of the raw screenshot (px) down: the iOS Sync screen's fine print
// carries the sandbox price, which would be wrong in every storefront (no prices in store material, docs/store/README.md).
// The frame stays full height like the others. Measured 2026-12-21 and again 2027-01-02 (the fine print starts at 1329,
// pt-BR's at 1395: its text runs a line longer).
const COVER_FROM = { 'ios/5': 1322, 'ios/pt-BR/5': 1388 };
const pngSize = (buf) => [buf.readUInt32BE(16), buf.readUInt32BE(20)];
const work = mkdtempSync(join(tmpdir(), 'subby-shots-'));

const css = (w, h) => `
  @font-face { font-family: Fredoka; src: url(data:font/ttf;base64,${font}); font-weight: 600; }
  html, body { margin: 0; width: ${w}px; height: ${h}px; overflow: hidden; }
  body { background: radial-gradient(120% 70% at 50% 0%, #1e2a5a 0%, #0e1b3d 60%, #0a1430 100%); font-family: Fredoka, sans-serif; color: #fff; }`;

function render(html, w, h, out) {
  const file = join(work, 'page.html');
  writeFileSync(file, html);
  mkdirSync(dirname(out), { recursive: true });
  execFileSync(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1', `--window-size=${w},${h}`, `--screenshot=${out}`, `file://${file}`], { stdio: 'ignore' });
}

function shot(platform, lang, n, caption) {
  const [w, h] = SIZES[platform];
  const raw = join(rawDir, platform, lang, `${n}.png`);
  const buf = readFileSync(raw);
  const img = buf.toString('base64');
  const [iw, ih] = pngSize(buf);
  const crop = CROP_TOP[platform];
  const pad = PAD_TOP[platform];
  const coverFrom = COVER_FROM[`${platform}/${lang}/${n}`] ?? COVER_FROM[`${platform}/${n}`];
  const top = Math.round(h * 0.155);
  const visible = ih - crop + pad;
  const scale = Math.min((h - top - Math.round(h * 0.035)) / visible, (w * 0.86) / iw);
  const frameH = Math.round(visible * scale);
  const frameTop = top + Math.max(0, Math.round((h - top - Math.round(h * 0.035) - frameH) / 2.4));
  const cover = coverFrom ? `<div class="cover" style="top: ${Math.round((coverFrom - crop) * scale)}px"></div>` : '';
  const html = `<!doctype html><meta charset="utf-8"><style>${css(w, h)}
    .cap { position: absolute; top: 0; left: ${w * 0.07}px; right: ${w * 0.07}px; height: ${top}px; display: flex; align-items: center; justify-content: center; text-align: center; font-size: ${Math.round(w * 0.066)}px; line-height: 1.15; letter-spacing: -0.01em; }
    .cap b { color: #ffc93c; font-weight: 600; }
    .frame { position: absolute; top: ${frameTop}px; left: 50%; transform: translateX(-50%); height: ${frameH}px; border-radius: ${Math.round(w * 0.05)}px; overflow: hidden; background: ${GROUND}; box-shadow: 0 ${w * 0.02}px ${w * 0.06}px rgba(0,0,0,.55); border: ${Math.max(2, Math.round(w * 0.004))}px solid rgba(255,255,255,.12); }
    .frame { width: ${Math.round(iw * scale)}px; }
    .screen { position: absolute; top: ${Math.round(pad * scale)}px; left: 0; right: 0; bottom: 0; overflow: hidden; }
    .screen img { width: ${Math.round(iw * scale)}px; margin-top: ${-Math.round(crop * scale)}px; display: block; }
    .cover { position: absolute; left: 0; right: 0; bottom: 0; background: ${GROUND}; }
  </style><div class="cap"><div>${caption}</div></div><div class="frame"><div class="screen"><img src="data:image/png;base64,${img}">${cover}</div></div>`;
  render(html, w, h, join(outDir, platform, lang, `${n}.png`));
}

function featureGraphic() {
  const [w, h] = [1024, 500];
  const html = `<!doctype html><meta charset="utf-8"><style>${css(w, h)}
    body { display: flex; align-items: center; gap: 56px; padding-left: 96px; box-sizing: border-box; }
    img { width: 260px; height: 260px; border-radius: 58px; box-shadow: 0 16px 48px rgba(0,0,0,.5); }
    h1 { margin: 0; font-size: 112px; font-weight: 600; line-height: 1; }
    p { margin: 18px 0 0; font-size: 40px; color: #ffc93c; }
  </style><img src="data:image/svg+xml;base64,${icon}"><div><h1>Subby</h1><p>Private Baby Tracker</p></div>`;
  render(html, w, h, join(outDir, 'feature-graphic.png'));
}

// The sub alone (from assets/brand/splash.svg), in its own units: x 8..88, y 12..76.
const SUB = `<circle cx="76" cy="22" r="3" fill="#7DD3FC" opacity="0.55"/><circle cx="83" cy="14" r="2" fill="#7DD3FC" opacity="0.45"/><circle cx="71" cy="12" r="1.6" fill="#7DD3FC" opacity="0.4"/>
  <path d="M54 34 V20 H62" fill="none" stroke="#FFC93C" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/>
  <rect x="40" y="30" width="20" height="14" rx="5" fill="#FFC93C"/><path d="M18 48 L8 40 L8 70 L18 62 Z" fill="#E8A317"/>
  <rect x="14" y="40" width="74" height="36" rx="18" fill="#FFC93C"/>
  <circle cx="32" cy="58" r="5" fill="#E8A317"/><circle cx="32" cy="58" r="3.2" fill="#1E2A5A"/>
  <circle cx="58" cy="58" r="12.5" fill="#E8A317"/><circle cx="58" cy="58" r="9.5" fill="#1E2A5A"/>
  <circle cx="57" cy="58" r="5.6" fill="#FFF1B8"/><circle cx="60" cy="55.6" r="4.7" fill="#1E2A5A"/>`;

function appStoreHeader(w, h) {
  // Drawn in a box 100 units tall; x runs to 100 * w / h. Seeded positions, so every run gives the same picture.
  const W = (100 * w) / h;
  const cx = W / 2;
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const stars = Array.from({ length: Math.round(W / 4) }, () => `<circle cx="${(rand() * W).toFixed(1)}" cy="${(rand() * 13).toFixed(1)}" r="${(0.12 + rand() * 0.22).toFixed(2)}" fill="#fff" opacity="${(0.35 + rand() * 0.5).toFixed(2)}"/>`).join('');
  const bubbles = Array.from({ length: Math.round(W / 3) }, () => {
    const x = rand() * W;
    const near = Math.abs(x - cx) < 22; // keep the sub's own space clear
    return near ? '' : `<circle cx="${x.toFixed(1)}" cy="${(22 + rand() * 66).toFixed(1)}" r="${(0.4 + rand() * 1.4).toFixed(2)}" fill="none" stroke="#7DD3FC" stroke-width="0.25" opacity="${(0.2 + rand() * 0.4).toFixed(2)}"/>`;
  }).join('');
  const rays = [-34, -18, -4, 12, 27].map((o, i) => `<path d="M${cx + o - 2} 16 L${cx + o + 2} 16 L${cx + o * 2.2 + 9} 100 L${cx + o * 2.2 - 9} 100 Z" fill="url(#ray)" opacity="${[0.5, 0.8, 1, 0.75, 0.45][i]}"/>`).join('');
  const wave = Array.from({ length: Math.ceil(W / 8) + 1 }, (_, i) => `Q ${i * 8 + 2} ${i % 2 ? 15 : 17}, ${i * 8 + 4} 16 T ${i * 8 + 8} 16`).join(' ');
  const floor = `M0 100 L0 92 C ${W * 0.12} 86, ${W * 0.25} 95, ${W * 0.38} 91 S ${W * 0.62} 88, ${W * 0.76} 92 S ${W * 0.92} 87, ${W} 91 L${W} 100 Z`;
  const weed = (x, s) => `<path d="M${x} 93 C ${x - 2 * s} ${93 - 6 * s}, ${x + 2 * s} ${93 - 10 * s}, ${x} ${93 - 16 * s}" fill="none" stroke="#2d6a63" stroke-width="${0.9 * s}" stroke-linecap="round" opacity="0.8"/>`;
  const weeds = [0.08, 0.11, 0.86, 0.9, 0.93].map((f, i) => weed(W * f, [1, 0.7, 0.8, 1.1, 0.6][i])).join('');
  const sub = 40 / 80; // the sub 40 units wide
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} 100" width="${w}" height="${h}" preserveAspectRatio="none">
    <defs>
      <linearGradient id="sea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0a1430"/><stop offset="0.16" stop-color="#0a1430"/><stop offset="0.161" stop-color="#22336b"/><stop offset="0.55" stop-color="#13224d"/><stop offset="1" stop-color="#0a1430"/></linearGradient>
      <linearGradient id="ray" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#9fc4ff" stop-opacity="0.16"/><stop offset="1" stop-color="#9fc4ff" stop-opacity="0"/></linearGradient>
      <radialGradient id="glow" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#ffc93c" stop-opacity="0.22"/><stop offset="1" stop-color="#ffc93c" stop-opacity="0"/></radialGradient>
    </defs>
    <rect width="${W}" height="100" fill="url(#sea)"/>
    ${stars}
    <g transform="translate(${cx + 30} 7)"><circle r="4.2" fill="#FFF1B8"/><circle cx="1.8" cy="-1.6" r="3.6" fill="#0a1430"/></g>
    <path d="M -4 16 ${wave} L ${W + 8} 19 L -4 19 Z" fill="#22336b"/>
    ${rays}
    ${bubbles}
    <ellipse cx="${cx}" cy="52" rx="34" ry="26" fill="url(#glow)"/>
    <path d="${floor}" fill="#081029"/>
    ${weeds}
    <g transform="translate(${cx - 48 * sub} ${52 - 44 * sub}) scale(${sub})">${SUB}</g>
  </svg>`;
  const html = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;width:${w}px;height:${h}px;overflow:hidden;background:#0a1430}svg{display:block}</style>${svg}`;
  render(html, w, h, join(outDir, `app-store-header-${w}x${h}.png`));
}

featureGraphic();
appStoreHeader(5244, 2950);
appStoreHeader(3840, 1646);
for (const platform of Object.keys(SIZES)) {
  const pdir = join(rawDir, platform);
  if (!existsSync(pdir)) continue;
  for (const lang of readdirSync(pdir)) {
    const caps = captions[lang];
    if (!caps) throw new Error(`no captions for ${lang}`);
    for (const f of readdirSync(join(pdir, lang)).filter((f) => /^\d+\.png$/.test(f))) {
      const n = Number(f.slice(0, -4));
      shot(platform, lang, n, caps[n - 1]);
    }
  }
}
console.log(`done → ${outDir}`);
