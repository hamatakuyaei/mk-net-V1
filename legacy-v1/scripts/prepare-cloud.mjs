// Produce private migration/secrets files, without printing any credentials.
// Run: node --env-file=.env scripts/prepare-cloud.mjs
import {DatabaseSync} from 'node:sqlite';
import {writeFileSync,mkdirSync} from 'node:fs';
mkdirSync('data',{recursive:true});
const db=new DatabaseSync('data/mk-net.sqlite',{readOnly:true});
const data={stations:db.prepare('SELECT * FROM stations').all().map(r=>({station:JSON.parse(r.metadata),tokenHash:r.token_hash})),subscriptions:db.prepare('SELECT * FROM subscriptions').all()};
writeFileSync('data/cloud-import.json',JSON.stringify(data),{mode:0o600});
const names=['ADMIN_TOKEN','VAPID_PUBLIC_KEY','VAPID_PRIVATE_KEY','VAPID_SUBJECT'];
const secrets=Object.fromEntries(names.map(k=>{if(!process.env[k])throw Error(`${k} missing`);return [k,process.env[k]];}));
writeFileSync('data/cloud-secrets.json',JSON.stringify(secrets),{mode:0o600});
db.close();console.log(`Prepared private cloud configuration: ${data.stations.length} station(s), ${data.subscriptions.length} subscription(s)`);
