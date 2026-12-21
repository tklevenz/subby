// Store screenshots with captions, and the Play feature graphic (LAUNCH.md R2/R3).
//
//   node docs/store/shots/compose.mjs <raw dir> <out dir>
//
// <raw dir>/<platform>/<lang>/<n>.png are the plain screenshots (n = 1..6, the order of captions.json);
// platform is "android" or "ios". Output: <out dir>/<platform>/<lang>/<n>.png, framed on navy with the caption,
// at the size each store wants (Play phone 1080×1920; App Store 6.9" 1320×2868), plus <out dir>/feature-graphic.png
// (1024×500). Rendered by headless Chrome, so nothing to install.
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
const SIZES = { android: [1080, 1920], ios: [1320, 2868] };
// The status bar is cut off (the emulator shows icons demo mode can't hide); px of the raw screenshot.
const CROP_TOP = { android: 84, ios: 0 };
// Shots shown only down to this row of the raw screenshot (px): the iOS Sync screen's fine print carries the sandbox
// price, which would be wrong in every storefront (no prices in store material, docs/store/README.md).
// Measured 2026-12-21: 25 px under the Set up sync button (pt-BR's text runs a line longer).
const KEEP_HEIGHT = { 'ios/5': 1322, 'ios/pt-BR/5': 1388 };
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
  const top = Math.round(h * 0.155);
  const visible = (KEEP_HEIGHT[`${platform}/${lang}/${n}`] ?? KEEP_HEIGHT[`${platform}/${n}`] ?? ih) - crop;
  const scale = Math.min((h - top - Math.round(h * 0.035)) / visible, (w * 0.86) / iw);
  const frameH = Math.round(visible * scale);
  // A short (cropped) frame sits in the middle of the space under the caption.
  const frameTop = top + Math.max(0, Math.round((h - top - Math.round(h * 0.035) - frameH) / 2.4));
  const html = `<!doctype html><meta charset="utf-8"><style>${css(w, h)}
    .cap { position: absolute; top: 0; left: ${w * 0.07}px; right: ${w * 0.07}px; height: ${top}px; display: flex; align-items: center; justify-content: center; text-align: center; font-size: ${Math.round(w * 0.066)}px; line-height: 1.15; letter-spacing: -0.01em; }
    .cap b { color: #ffc93c; font-weight: 600; }
    .frame { position: absolute; top: ${frameTop}px; left: 50%; transform: translateX(-50%); height: ${frameH}px; border-radius: ${Math.round(w * 0.05)}px; overflow: hidden; box-shadow: 0 ${w * 0.02}px ${w * 0.06}px rgba(0,0,0,.55); border: ${Math.max(2, Math.round(w * 0.004))}px solid rgba(255,255,255,.12); }
    .frame { width: ${Math.round(iw * scale)}px; }
    .frame img { width: ${Math.round(iw * scale)}px; margin-top: ${-Math.round(crop * scale)}px; display: block; }
  </style><div class="cap"><div>${caption}</div></div><div class="frame"><img src="data:image/png;base64,${img}"></div>`;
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

featureGraphic();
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
