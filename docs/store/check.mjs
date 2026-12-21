// Checks the store listings in this folder (README.md): field lengths and the App Store keyword rules.
//   node docs/store/check.mjs
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const LIMITS = {
  Title: 30,
  'Short description': 80,
  Name: 30,
  Subtitle: 30,
  Keywords: 100,
  'Promotional text': 170,
  Description: 4000,
};

const dir = dirname(fileURLToPath(import.meta.url));
const length = (s) => [...s].length; // the stores count characters, not UTF-16 units
const words = (s) => s.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
let failed = false;

for (const file of readdirSync(dir).filter((f) => f.endsWith('.md') && !['README.md', 'forms.md'].includes(f)).sort()) {
  const text = readFileSync(join(dir, file), 'utf8');
  const fields = {};
  for (const [, name, body] of text.matchAll(/^## (.+)\n```text\n([\s\S]*?)\n```/gm)) fields[name.trim()] = body;
  const problems = [];
  for (const [name, limit] of Object.entries(LIMITS)) {
    if (fields[name] === undefined) problems.push(`${name}: missing`);
    else if (length(fields[name]) > limit) problems.push(`${name}: ${length(fields[name])} > ${limit}`);
  }
  const kw = fields.Keywords ?? '';
  if (/,\s|\s,/.test(kw)) problems.push('Keywords: spaces around commas');
  const taken = new Set([...words(fields.Name ?? ''), ...words(fields.Subtitle ?? '')]);
  const list = kw.split(',').map((k) => k.trim().toLocaleLowerCase()).filter(Boolean);
  for (const k of list) {
    for (const w of words(k)) if (taken.has(w) || taken.has(w.replace(/s$/, ''))) problems.push(`Keywords: "${w}" is already in the name or subtitle`);
  }
  const dupes = list.filter((k, i) => list.indexOf(k) !== i);
  if (dupes.length) problems.push(`Keywords: repeated ${dupes.join(', ')}`);
  if (/android|google play|iphone|ipad|app store/i.test(fields.Description ?? '')) problems.push('Description: names a platform or store');

  const summary = Object.keys(LIMITS).map((n) => `${n} ${fields[n] === undefined ? '-' : length(fields[n])}/${LIMITS[n]}`).join(' · ');
  console.log(`${problems.length ? '✗' : '✓'} ${file}  ${summary}`);
  for (const p of problems) console.log(`    ${p}`);
  failed ||= problems.length > 0;
}
process.exit(failed ? 1 : 0);
