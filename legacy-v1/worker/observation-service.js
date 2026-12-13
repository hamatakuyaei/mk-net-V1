import { randomBytes,randomUUID } from 'node:crypto';
import webpush from 'web-push';
import { hash,equalSecret } from '../shared/security.js';
import { validateStation,validateBatch,requireValid } from '../shared/validation.js';
import { Engine } from '../server/engine.js';
import { createPush,validateSubscription } from '../server/push.js';
import {PublicRegistry,PUBLIC_STATION_LIMIT,REGISTRATION_DAILY_LIMIT} from './public-registry.js';

export const CLOUD_SCHEMA=`
 CREATE TABLE IF NOT EXISTS stations(id TEXT PRIMARY KEY,metadata TEXT NOT NULL,token_hash TEXT NOT NULL,status TEXT);
 CREATE TABLE IF NOT EXISTS batches(station_id TEXT,sequence INTEGER,started_at REAL,received_at REAL,body TEXT,PRIMARY KEY(station_id,sequence));
 CREATE INDEX IF NOT EXISTS batch_time ON batches(received_at);
 CREATE INDEX IF NOT EXISTS station_time ON batches(station_id,started_at);
 CREATE TABLE IF NOT EXISTS ingest_checkpoints(station_id TEXT PRIMARY KEY,next_sequence INTEGER NOT NULL,next_at REAL NOT NULL);
 CREATE TABLE IF NOT EXISTS subscriptions(id TEXT PRIMARY KEY,token_hash TEXT,station_id TEXT,threshold REAL,body TEXT,last_sent REAL DEFAULT 0,above INTEGER DEFAULT 0);
`;
const thresholds=[.5,1.5,2.5,3.5,4.5,5,5.5,6,6.5];
export const storageQuotaError=error=>/exceeded.*(?:rows written|storage)|quota/i.test(error?.message||'');
const token=()=>randomBytes(32).toString('base64url');
export async function sendCloudPush(subscription,payload,options){
  const details=webpush.generateRequestDetails(subscription,payload,options);
  const r=await fetch(details.endpoint,{method:details.method,headers:details.headers,body:details.body,redirect:'error',signal:AbortSignal.timeout(5000)});
  if(!r.ok)throw Object.assign(new Error('push delivery failed'),{statusCode:r.status});
  await r.body?.cancel();
}
async function readJson(request){
  requireValid(request.headers.get('content-type')?.includes('application/json'),'JSON required');
  const reader=request.body?.getReader();requireValid(reader,'body required');
  const chunks=[];let size=0;
  while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>131072){await reader.cancel();throw Object.assign(new Error('payload too large'),{status:413});}chunks.push(value);}
  const all=new Uint8Array(size);let offset=0;for(const c of chunks){all.set(c,offset);offset+=c.length;}
  try{return JSON.parse(new TextDecoder().decode(all));}catch{throw Object.assign(new Error('invalid JSON'),{status:400});}
}
export class ObservationService{
  constructor(db,env,{broadcast=()=>{},waitUntil=()=>{},sendPush=sendCloudPush,readOnly=false,publicRegistry}={}){
    this.db=db;this.env=env;this.broadcast=broadcast;this.waitUntil=waitUntil;this.engine=new Engine();this.requests=new Map();this.live=new Map();this.cursors=new Map();
    this.storageReadOnly=readOnly;
    this.publicRegistry=publicRegistry||new PublicRegistry(env.PUBLIC_REGISTRY_DB,env.ADMIN_TOKEN);
    this.publicIngestRates=new Map();
    // Existing devices must keep working even after the daily write allowance is exhausted.
    if(!readOnly&&!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='stations'").get())db.exec(CLOUD_SCHEMA);
    try{if(!readOnly)db.exec('CREATE TABLE IF NOT EXISTS ingest_checkpoints(station_id TEXT PRIMARY KEY,next_sequence INTEGER NOT NULL,next_at REAL NOT NULL)');}
    catch(error){if(!storageQuotaError(error))throw error;this.storageReadOnly=true;}
    this.hasCheckpoints=!readOnly&&Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ingest_checkpoints'").get());
    this.push=createPush(db,env,sendPush);
    // Capture the old high-water mark before legacy records expire, even for offline devices.
    for(const row of db.prepare('SELECT id FROM stations').all())this.cursor(row.id);
  }
  stationRow(id){return this.publicRegistry.rows.get(id)||this.db.prepare('SELECT * FROM stations WHERE id=?').get(id);}
  list(){return [...this.db.prepare('SELECT * FROM stations ORDER BY id').all(),...this.publicRegistry.rows.values()].filter(row=>row.is_public!==0).sort((a,b)=>a.id.localeCompare(b.id)).map(row=>{
    const status=this.engine.summary(row.id);
    status.online=Date.now()-(status.lastReceived||0)<10000&&Date.now()-(status.lastSampleAt||0)<10000;
    return {...JSON.parse(row.metadata),status};
  });}
  clean(){
    // Existing legacy records expire on their original schedule; no new waveforms enter this table.
    try{this.db.prepare('DELETE FROM batches WHERE received_at<?').run(Date.now()-86400000);}
    catch(error){if(!storageQuotaError(error))throw error;this.storageReadOnly=true;}
    for(const [id,entries] of this.live){const recent=entries.filter(b=>b.startedAt+b.samples.length*1000/b.sampleRate>Date.now()-120000);if(recent.length)this.live.set(id,recent);else{this.live.delete(id);this.engine.states.delete(id);}}
  }
  resumeStorage(){
    if(!this.storageReadOnly)return;
    try{
      this.db.exec('CREATE TABLE IF NOT EXISTS ingest_checkpoints(station_id TEXT PRIMARY KEY,next_sequence INTEGER NOT NULL,next_at REAL NOT NULL)');
      this.hasCheckpoints=true;
      for(const [id,cursor] of this.cursors){
        const until=cursor.sequence+1025;
        this.db.prepare('INSERT INTO ingest_checkpoints(station_id,next_sequence,next_at) VALUES(?,?,?) ON CONFLICT(station_id) DO UPDATE SET next_sequence=excluded.next_sequence,next_at=excluded.next_at').run(id,until,cursor.nextAt);
        cursor.reservedUntil=until;
      }
      this.storageReadOnly=false;
    }catch(error){if(!storageQuotaError(error))throw error;}
  }
  cursor(id){
    if(this.cursors.has(id))return this.cursors.get(id);
    const checkpoint=this.hasCheckpoints?this.db.prepare('SELECT * FROM ingest_checkpoints WHERE station_id=?').get(id):null;
    // One-time compatibility with the former storage format. Do not restore raw waveforms.
    const legacy=checkpoint?null:this.db.prepare('SELECT sequence,body FROM batches WHERE station_id=? ORDER BY sequence DESC LIMIT 1').get(id);
    const previous=legacy?JSON.parse(legacy.body):null;
    const next=Math.max(checkpoint?.next_sequence??(legacy?legacy.sequence+1:0),this.storageReadOnly?Date.now()*1024:0);
    const cursor={sequence:next-1,nextAt:checkpoint?.next_at??(previous?previous.startedAt+previous.samples.length*1000/previous.sampleRate:0),reservedUntil:checkpoint?next:0};
    if(legacy&&!this.storageReadOnly){try{this.db.prepare('INSERT INTO ingest_checkpoints(station_id,next_sequence,next_at) VALUES(?,?,?)').run(id,next,cursor.nextAt);cursor.reservedUntil=next;}catch(error){if(!storageQuotaError(error))throw error;this.storageReadOnly=true;cursor.sequence=Math.max(cursor.sequence,Date.now()*1024-1);}}
    this.cursors.set(id,cursor);return cursor;
  }
  ingestStreamBatch(id,batch){
    const row=this.stationRow(id);if(!row)return null;
    const station=JSON.parse(row.metadata);
    const cursor=this.cursor(id),now=Date.now();
    const sequence=cursor.sequence+1;
    const startedAt=Math.max(batch.startedAt,cursor.nextAt);
    const fullBatch={sequence,startedAt,sampleRate:station.sampleRate,unit:'gal',sensorModel:batch.sensorModel||station.sensor?.model,samples:batch.samples};
    const nextAt=startedAt+fullBatch.samples.length*1000/station.sampleRate;
    if(!this.storageReadOnly&&sequence>=cursor.reservedUntil){
      const until=sequence+1024;
      if(Number.isSafeInteger(until)){
        try{this.db.prepare('INSERT INTO ingest_checkpoints(station_id,next_sequence,next_at) VALUES(?,?,?) ON CONFLICT(station_id) DO UPDATE SET next_sequence=excluded.next_sequence,next_at=excluded.next_at').run(id,until,nextAt);cursor.reservedUntil=until;}
        catch(error){if(!storageQuotaError(error))throw error;this.storageReadOnly=true;}
      }
    }
    const status=this.engine.ingest(station,fullBatch);
    cursor.sequence=sequence;cursor.nextAt=nextAt;
    const recent=(this.live.get(id)||[]).filter(b=>b.startedAt+b.samples.length*1000/b.sampleRate>now-120000);
    recent.push(fullBatch);this.live.set(id,recent.slice(-300));
    if(row.is_public!==0)this.broadcast({type:'samples',stationId:id,batch:fullBatch,status},id);
    if(!this.storageReadOnly&&row.is_public!==0)this.waitUntil(this.push.notify(station,status).catch(()=>console.warn(JSON.stringify({event:'cloud_push_error'}))));
    return status;
  }
  async fetch(request){
    try{
      if(this.publicRegistry.rows?.size>0){void this.publicRegistry.refresh().catch(()=>{});}
      else{try{await this.publicRegistry.refresh();}catch{/* Existing stations must survive a registry outage. */}}
      return await this.handle(request);
    }catch(error){
      if(!error.status)console.error(JSON.stringify({event:'cloud_api_error',message:error.message}));
      return this.json({error:error.status?error.message:'internal error'},error.status||500);
    }
  }
  json(body,status=200){return Response.json(body,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});}
  async handle(request){
    const url=new URL(request.url),path=url.pathname,method=request.method;
    const auth=request.headers.get('authorization')?.replace(/^Bearer /,'');
    const admin=()=>{if(!this.env.ADMIN_TOKEN||!equalSecret(auth,this.env.ADMIN_TOKEN))throw Object.assign(new Error('admin authentication required'),{status:401});};
    const key=request.headers.get('CF-Connecting-IP')||'local',now=Date.now();
    for(const [ip,entry] of this.requests)if(now-entry.time>60000)this.requests.delete(ip);
    let counter=this.requests.get(key);if(!counter){if(this.requests.size>=10000)return this.json({error:'busy'},503);counter={time:now,count:0};this.requests.set(key,counter);}
    if(++counter.count>1800)return this.json({error:'rate limit'},429);
    if(path==='/api/v1/health'&&method==='GET')return this.json({ok:true,version:'0.4.0',backend:this.env.SELF_HOSTED==='true'?'nodejs-selfhost':'cloudflare-durable-object',pcRequired:this.env.SELF_HOSTED==='true',waveformStorage:'memory',waveformRetentionSeconds:120,storageReadOnly:this.storageReadOnly,pushPaused:this.storageReadOnly});
    if(path==='/api/v1/config'&&method==='GET')return this.json({vapidPublicKey:this.push.enabled?this.env.VAPID_PUBLIC_KEY:null,referenceWindowSeconds:60,backend:this.env.SELF_HOSTED==='true'?'nodejs-selfhost':'cloudflare',publicRegistration:{enabled:Boolean(this.env.PUBLIC_REGISTRY_DB||this.env.REGISTRY_URL),url:'/participate/',maximumStations:20,maximumTotalStations:200,requiresLogin:this.env.SELF_HOSTED==='true',perIpPerDay:this.env.SELF_HOSTED==='true'?null:REGISTRATION_DAILY_LIMIT,metadataStorage:'d1'}});
    if(path==='/api/v1/stations'&&method==='GET')return this.json({stations:this.list()});
    if(path==='/api/v1/admin/export'&&method==='GET'){
      admin();return this.json({stations:this.db.prepare('SELECT * FROM stations ORDER BY id').all().map(r=>({station:JSON.parse(r.metadata),tokenHash:r.token_hash})),subscriptions:this.db.prepare('SELECT * FROM subscriptions').all()});
    }
    if(path==='/api/v1/stations/register'&&method==='POST'){
      const origin=request.headers.get('origin');
      if(origin&&origin!==url.origin&&!(this.env.ALLOWED_ORIGINS||'').split(',').includes(origin))return this.json({error:'cross-origin registration is not allowed'},403);
      const registered=await this.publicRegistry.register(await readJson(request),key);
      this.broadcast({type:'stations',stations:this.list()});return this.json(registered,201);
    }
    if(path==='/api/v1/admin/import'&&method==='POST'){
      admin();const data=await readJson(request);
      requireValid(this.db.prepare('SELECT count(*) n FROM stations').get().n===0,'cloud already initialized');
      requireValid(Array.isArray(data.stations)&&data.stations.length>0&&data.stations.length<=100,'invalid station import');
      const stations=data.stations.map(r=>({station:validateStation(r.station),tokenHash:r.tokenHash}));
      requireValid(stations.every(s=>/^[a-f0-9]{64}$/.test(s.tokenHash)),'invalid token hash');
      const subscriptions=data.subscriptions||[];requireValid(Array.isArray(subscriptions)&&subscriptions.length<=10000,'invalid subscriptions');
      for(const r of subscriptions){requireValid(typeof r.id==='string'&&/^[a-f0-9]{64}$/.test(r.token_hash)&&stations.some(s=>s.station.id===r.station_id)&&thresholds.includes(r.threshold),'invalid subscription');validateSubscription(JSON.parse(r.body));}
      this.db.transaction(()=>{
        for(const r of stations)this.db.prepare('INSERT INTO stations(id,metadata,token_hash) VALUES(?,?,?)').run(r.station.id,JSON.stringify(r.station),r.tokenHash);
        for(const r of subscriptions)this.db.prepare('INSERT INTO subscriptions(id,token_hash,station_id,threshold,body,last_sent,above) VALUES(?,?,?,?,?,?,?)').run(r.id,r.token_hash,r.station_id,r.threshold,r.body,r.last_sent||0,0);
      });
      this.broadcast({type:'stations',stations:this.list()});return this.json({importedStations:stations.length,importedSubscriptions:subscriptions.length},201);
    }
    if(path==='/api/v1/stations'&&method==='POST'){
      admin();const s=validateStation(await readJson(request));requireValid(typeof s.sensor.rangeG==='number','rangeG required');
      requireValid(!this.db.prepare('SELECT id FROM stations WHERE id=?').get(s.id),'station already exists');
      const secret=token();this.db.prepare('INSERT INTO stations(id,metadata,token_hash) VALUES(?,?,?)').run(s.id,JSON.stringify(s),hash(secret));
      this.broadcast({type:'stations',stations:this.list()});return this.json({station:s,token:secret},201);
    }
    const match=path.match(/^\/api\/v1\/stations\/([a-z0-9-]{3,40})\/(samples|latest|waveform|session)$/);
    if(match){
      const [,id,kind]=match,row=this.stationRow(id);
      if(kind==='session'&&method==='GET'){
        if(!row||!equalSecret(hash(auth||''),row.token_hash))return this.json({error:'station authentication required'},401);
        const station=JSON.parse(row.metadata);
        return this.json({nextSequence:this.cursor(id).sequence+1,serverTime:Date.now(),sensor:station.sensor,sampleRate:station.sampleRate});
      }
      if(kind==='samples'&&method==='POST'){
        if(!row||!equalSecret(hash(auth||''),row.token_hash))return this.json({error:'station authentication required'},401);
        const station=JSON.parse(row.metadata),batch=validateBatch(await readJson(request),station);
        if(id.startsWith('pub-')){
          let rate=this.publicIngestRates.get(id);if(!rate||now-rate.at>=10000){rate={at:now,count:0,samples:0};this.publicIngestRates.set(id,rate);}
          if(++rate.count>30||(rate.samples+=batch.samples.length)>station.sampleRate*15)return this.json({error:'station upload rate limit'},429);
        }
        const cursor=this.cursor(id);
        if(batch.sequence<=cursor.sequence)return this.json({error:'sequence must increase',lastSequence:cursor.sequence},409);
        requireValid(batch.startedAt>=cursor.nextAt-2,'overlapping samples');
        const nextAt=batch.startedAt+batch.samples.length*1000/station.sampleRate;
        // Reserve a block rather than writing every second. A restart skips unused numbers.
        // This prevents replay without persisting samples or per-second status.
        if(!this.storageReadOnly&&batch.sequence>=cursor.reservedUntil){
          const until=batch.sequence+1024;requireValid(Number.isSafeInteger(until),'sequence exhausted');
          try{this.db.prepare('INSERT INTO ingest_checkpoints(station_id,next_sequence,next_at) VALUES(?,?,?) ON CONFLICT(station_id) DO UPDATE SET next_sequence=excluded.next_sequence,next_at=excluded.next_at').run(id,until,nextAt);}
          catch(error){if(!storageQuotaError(error))throw error;this.storageReadOnly=true;cursor.sequence=Math.max(cursor.sequence,Date.now()*1024-1);return this.json({error:'sequence must increase',lastSequence:cursor.sequence},409);}
          cursor.reservedUntil=until;
        }
        const status=this.engine.ingest(station,batch);
        cursor.sequence=batch.sequence;cursor.nextAt=nextAt;
        const recent=(this.live.get(id)||[]).filter(b=>b.startedAt+b.samples.length*1000/b.sampleRate>now-120000);
        recent.push(batch);this.live.set(id,recent.slice(-300));
        if(row.is_public!==0)this.broadcast({type:'samples',stationId:id,batch,status},id);
        if(!this.storageReadOnly&&row.is_public!==0)this.waitUntil(this.push.notify(station,status).catch(()=>console.warn(JSON.stringify({event:'cloud_push_error'}))));
        return this.json({accepted:batch.samples.length,sequence:batch.sequence,status},202);
      }
      if(!row)return this.json({error:'station not found'},404);
      if(row.is_public===0)return this.json({error:'station not found'},404);
      if(kind==='latest'&&method==='GET'){
        const latest=this.live.get(id)?.at(-1);
        return this.json({station:JSON.parse(row.metadata),status:this.list().find(s=>s.id===id).status,batch:latest&&latest.startedAt+latest.samples.length*1000/latest.sampleRate>now-120000?latest:null});
      }
      if(kind==='waveform'&&method==='GET'){
        const seconds=Math.min(120,Math.max(1,Number(url.searchParams.get('seconds'))||60));
        return this.json({stationId:id,unit:'gal',storage:'memory',batches:(this.live.get(id)||[]).filter(b=>b.startedAt+b.samples.length*1000/b.sampleRate>now-seconds*1000)});
      }
    }
    if(path==='/api/v1/push/subscriptions'&&method==='POST'){
      if(!this.push.enabled)return this.json({error:'push not configured'},503);
      const data=await readJson(request);const row=this.stationRow(data.stationId);requireValid(row&&row.is_public!==0,'unknown station');requireValid(thresholds.includes(data.threshold),'invalid threshold');
      const subscription=validateSubscription(data.subscription);requireValid(this.db.prepare('SELECT count(*) n FROM subscriptions').get().n<10000,'subscription capacity reached');
      const id=randomUUID(),secret=token();this.db.prepare('INSERT INTO subscriptions(id,token_hash,station_id,threshold,body) VALUES(?,?,?,?,?)').run(id,hash(secret),data.stationId,data.threshold,JSON.stringify(subscription));
      return this.json({id,token:secret},201);
    }
    const sub=path.match(/^\/api\/v1\/push\/subscriptions\/([a-f0-9-]+)$/);
    if(sub&&method==='DELETE'){
      const row=this.db.prepare('SELECT token_hash FROM subscriptions WHERE id=?').get(sub[1]);if(!row||!equalSecret(hash(auth||''),row.token_hash))return this.json({error:'subscription authentication required'},401);
      this.db.prepare('DELETE FROM subscriptions WHERE id=?').run(sub[1]);return new Response(null,{status:204});
    }
    return this.json({error:'not found'},404);
  }
}
