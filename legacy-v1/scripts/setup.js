import { existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import webpush from 'web-push';
if(existsSync('.env')) { console.log('.env already exists; preserved.');process.exit(0); }
const keys=webpush.generateVAPIDKeys();
const content=`PORT=3000\nADMIN_TOKEN=${randomBytes(32).toString('base64url')}\nVAPID_PUBLIC_KEY=${keys.publicKey}\nVAPID_PRIVATE_KEY=${keys.privateKey}\nVAPID_SUBJECT=mailto:rpiuser1923@gmail.com\nSERIAL_PORT=COM8\nSERIAL_BAUD=460800\nAPI_BASE=http://127.0.0.1:3000\nSTATION_ID=mk-001\nSTATION_TOKEN=\n# Set the same ORIGIN_SECRET here and in Wrangler secrets before Tunnel publication.\n# ORIGIN_SECRET=\n`;
writeFileSync('.env',content,{mode:0o600});
mkdirSync('data',{recursive:true});
console.log('Created private .env. Run the server, then npm run station:init.');

