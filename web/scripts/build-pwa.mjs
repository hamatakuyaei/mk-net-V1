import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';

const shell = ['/', '/offline.html', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png'];
for (const name of readdirSync('dist/assets').sort()) {
  if (/\.(js|css)$/.test(name)) shell.push('/assets/' + name);
}
const template = readFileSync('src/public/sw.js', 'utf8');
const digest = createHash('sha256').update(template);
for (const url of shell) {
  digest.update(url).update(readFileSync(url === '/' ? 'dist/index.html' : 'dist' + url));
}
const worker = template
  .replace('__BUILD_ID__', digest.digest('hex').slice(0, 16))
  .replace('__PRECACHE_MANIFEST__', JSON.stringify(shell));
writeFileSync('dist/sw.js', worker);
console.log(`PWA: prepared ${shell.length} application shell resources.`);
