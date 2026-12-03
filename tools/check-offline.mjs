// Fails if sw.js's offline file list is missing a game file or lists one that doesn't exist.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const listed = [...readFileSync('sw.js', 'utf8').matchAll(/'\.\/([^']*)'/g)].map((m) => m[1]).filter(Boolean);
const walk = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : [join(dir, f)]));
const needed = ['index.html', 'style.css', 'manifest.webmanifest', ...['assets', 'src', 'vendor'].flatMap(walk)]
  .filter((f) => !f.endsWith('LICENSE'));

const missingFromList = needed.filter((f) => !listed.includes(f));
const missingOnDisk = listed.filter((f) => !existsSync(f));
for (const f of missingFromList) console.error(`Not saved for offline play (add it to FILES in sw.js): ${f}`);
for (const f of missingOnDisk) console.error(`Listed in sw.js but missing: ${f}`);
if (missingFromList.length || missingOnDisk.length) process.exit(1);
console.log(`Offline list OK: ${listed.length} files.`);
