// Read the existing Wrangler OAuth token in memory; never print or persist it.
import {readFileSync} from 'node:fs';
const config=readFileSync(process.env.APPDATA+'/xdg.config/.wrangler/config/default.toml','utf8');
const token=config.match(/^oauth_token\s*=\s*"([^"]+)"/m)?.[1];
if(!token)throw Error('Wrangler login required');
async function api(path){const r=await fetch('https://api.cloudflare.com/client/v4'+path,{headers:{Authorization:`Bearer ${token}`}});const j=await r.json();if(!j.success)throw Error(JSON.stringify(j.errors));return j.result;}
const zones=await api('/zones?name=nittc.jp');console.log('Zones:',zones.map(z=>({id:z.id,name:z.name,status:z.status})));
for(const z of zones){try{const records=await api(`/zones/${z.id}/dns_records?name=mk-net2.nittc.jp`);console.log('Target DNS:',records.map(r=>({id:r.id,type:r.type,name:r.name,content:r.content})));}catch{console.log('DNS API: not permitted by current OAuth scopes');}}
const tunnels=await api('/accounts/0c71822f0122d2f5ed64ada495cc145b/cfd_tunnel?is_deleted=false');console.log('Tunnels:',tunnels.map(t=>({id:t.id,name:t.name,status:t.status})));
const namespaces=await api('/accounts/0c71822f0122d2f5ed64ada495cc145b/workers/durable_objects/namespaces');console.log('MK namespaces:',namespaces.filter(n=>n.script==='mk-net'));
