import {writeFileSync} from 'node:fs';
import {X509Certificate} from 'node:crypto';
const urls=[1,2,3,4].map(i=>`https://pki.goog/repo/certs/gtsr${i}.pem`).concat('https://letsencrypt.org/certs/isrgrootx1.pem');
const certificates=[];
for(const url of urls){const r=await fetch(url);if(!r.ok)throw Error(`Certificate HTTP ${r.status}`);const pem=await r.text();const cert=new X509Certificate(pem);if(!cert.ca)throw Error('Not a CA certificate');certificates.push(pem.trim());}
writeFileSync('firmware/mk-net/trust-roots.h',`// Public roots: pki.goog GTS R1-R4 and letsencrypt.org ISRG Root X1.\n// Retrieved ${new Date().toISOString().slice(0,10)}. Refresh with scripts/update-trust-roots.mjs.\n#pragma once\nstatic const char MK_ROOT_CA[] PROGMEM = R"ROOT(\n${certificates.join('\n')}\n)ROOT";\n`);
console.log(`Validated ${certificates.length} public CA certificates`);
