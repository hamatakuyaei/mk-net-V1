import {PublicRegistry,PUBLIC_STATION_LIMIT,REGISTRATION_DAILY_LIMIT} from './public-registry.js';
import {equalSecret} from '../shared/security.js';
import {accountApi} from './accounts.js';
import {sendLoginCode} from './mail.js';
const json=(body,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
export async function readBody(request){
  if(!request.headers.get('content-type')?.includes('application/json'))throw Object.assign(Error('JSON required'),{status:400});
  const reader=request.body?.getReader();if(!reader)throw Object.assign(Error('body required'),{status:400});
  let size=0,parts=[];
  while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>131072){await reader.cancel();throw Object.assign(Error('payload too large'),{status:413});}parts.push(value);}
  try{const bytes=new Uint8Array(size);let at=0;for(const p of parts){bytes.set(p,at);at+=p.length;}return JSON.parse(new TextDecoder().decode(bytes));}catch{throw Object.assign(Error('invalid JSON'),{status:400});}
}
export async function registryApi(request,env){
  const url=new URL(request.url),path=url.pathname,internal=path==='/internal/registry';
  if(path.startsWith('/api/v1/auth/')||path.startsWith('/api/v1/account/'))return accountApi(request,env,{readBody,
    sendCode:(email,code)=>sendLoginCode(env,email,code),
    syncRegistry:async()=>{try{const r=await fetch(new URL('/internal/registry-sync',env.REALTIME_BASE_URL),{method:'POST',headers:{Authorization:'Bearer '+env.ORIGIN_SECRET},redirect:'manual',signal:AbortSignal.timeout(15000)});await r.body?.cancel();return r.ok;}catch{return false;}}
  });
  if(internal){
    if(request.method!=='GET')return json({error:'method not allowed'},405);
    if(!env.ORIGIN_SECRET||!equalSecret(request.headers.get('authorization')?.replace(/^Bearer /,''),env.ORIGIN_SECRET))return json({error:'authentication required'},401);
  }
  try{
    const registry=new PublicRegistry(env.PUBLIC_REGISTRY_DB,env.ADMIN_TOKEN);
    if(internal){
      await registry.refresh();let legacy=JSON.parse(env.STATION_REGISTRY_SNAPSHOT||'[]');
      const {results}=env.PUBLIC_REGISTRY_DB?await env.PUBLIC_REGISTRY_DB.prepare('SELECT id FROM participant_stations').all():{results:[]};const shadowed=new Set(results.map(r=>r.id));legacy=legacy.filter(r=>!shadowed.has(r.station.id));
      return json({rows:[...legacy.map(r=>({id:r.station.id,metadata:JSON.stringify(r.station),token_hash:r.tokenHash})),...registry.rows.values()]});
    }
    if(path==='/api/v1/stations/register'&&request.method==='POST'){
      return json({error:'user authentication required',loginUrl:'/participate/'},401);
    }
    if(path==='/api/v1/config'&&request.method==='GET')return json({backend:'nodejs-selfhost',realtimeBaseUrl:env.REALTIME_BASE_URL,vapidPublicKey:env.VAPID_PUBLIC_KEY||null,referenceWindowSeconds:60,publicRegistration:{enabled:Boolean(env.PUBLIC_REGISTRY_DB),url:'/participate/',maximumStations:20,maximumTotalStations:200,requiresLogin:true,perIpPerDay:null,metadataStorage:'d1'}});
    return null;
  }catch(error){return json({error:error.status?error.message:'registry temporarily unavailable'},error.status||503);}
}
