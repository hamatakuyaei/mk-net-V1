import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {ObservationService} from '../worker/observation-service.js';
import {PublicRegistry,PUBLIC_STATION_LIMIT} from '../worker/public-registry.js';
import {memoryRegistry} from '../worker/memory-registry.js';
import {hash} from '../shared/security.js';
import {apiPreflight,withApiCors} from '../shared/api-cors.js';
const data={name:'一般参加テスト',latitude:35,longitude:139,sampleRate:120,sensor:{model:'LSM6DSV16X',rangeG:2,resolutionBits:16,noiseDensityUgSqrtHz:null},installation:'test',demo:true,consent:true};
function d1(t){const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec(readFileSync(new URL('../worker/migrations/0001_public_registry.sql',import.meta.url),'utf8'));return {db,prepare(query){let args=[];return {bind(...values){args=values;return this;},async all(){return {results:db.prepare(query).all(...args)};},async run(){const r=db.prepare(query).run(...args);return {meta:{changes:Number(r.changes)}};}};}};}
function fixture(t){const db=new DatabaseSync(':memory:');t.after(()=>db.close());const store=d1(t),env={ADMIN_TOKEN:'a'.repeat(40),PUBLIC_REGISTRY_DB:store};const service=new ObservationService(db,env);const req=(path,body,token,extra={})=>service.fetch(new Request('https://test/api/v1'+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json','CF-Connecting-IP':'192.0.2.1',...(token?{Authorization:'Bearer '+token}:{}),...extra},...(body?{body:JSON.stringify(body)}:{})}));return {db,store,env,service,req};}
test('any participant can register; private station token works only for its own station and survives restart',async t=>{
  const {db,store,env,service,req}=fixture(t);
  const response=await req('/stations/register',data);assert.equal(response.status,201);const {station,token}=await response.json();assert.match(station.id,/^pub-/);assert.equal(token.length,43);
  const serialized=JSON.stringify(store.db.prepare('SELECT * FROM participant_stations WHERE id=?').get(station.id));assert.ok(!serialized.includes(token));assert.ok(serialized.includes(hash(token)));
  const list=await (await req('/stations')).json();assert.equal(list.stations.length,1);assert.ok(!JSON.stringify(list).includes(hash(token)));assert.ok(!JSON.stringify(list).includes(token));
  const session=await (await req(`/stations/${station.id}/session`,null,token)).json();assert.equal(session.nextSequence,0);
  assert.equal((await req('/stations/mk-001/session',null,token)).status,401);
  assert.equal((await req(`/stations/${station.id}/session`,null,'wrong')).status,401);
  const batch={sequence:0,startedAt:Date.now()-1000,sampleRate:120,unit:'gal',samples:Array.from({length:120},()=>[0,0,980])};assert.equal((await req(`/stations/${station.id}/samples`,batch,token)).status,202);
  assert.equal(db.prepare('SELECT count(*) n FROM batches').get().n,0);assert.deepEqual(store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name),['participant_stations'],'D1 has metadata only, no waveform table');
  const restarted=new ObservationService(db,env);const r=await restarted.fetch(new Request(`https://test/api/v1/stations/${station.id}/session`,{headers:{Authorization:'Bearer '+token}}));assert.equal(r.status,200);assert.equal((await r.json()).nextSequence,1024);
  assert.equal((await req('/stations', {...data,id:'admin-owned'})).status,401,'existing administrator endpoint stays protected');
});
test('public registration rejects unacknowledged metadata, custom IDs and cross-origin enrollment',async t=>{
  const {req,store}=fixture(t);
  assert.equal((await req('/stations/register',{...data,consent:false})).status,400);
  assert.equal((await req('/stations/register',{...data,id:'mk-001'})).status,400);
  assert.equal((await req('/stations/register',data,null,{Origin:'https://unrelated.example'})).status,403);
  assert.equal(store.db.prepare('SELECT count(*) n FROM participant_stations').get().n,0);
});
test('daily limit and concurrent enrollments remain bounded; D1 outage never issues a credential',async t=>{
  const store=d1(t),registry=new PublicRegistry(store,'secret');let now=Date.now();t.mock.method(Date,'now',()=>now);
  for(let i=0;i<3;i++){await registry.register(data,'192.0.2.1');now+=2000;}
  await assert.rejects(()=>registry.register(data,'192.0.2.1'),e=>e.status===429);
  const restarted=new PublicRegistry(store,'secret');await assert.rejects(()=>restarted.register(data,'192.0.2.1'),e=>e.status===429);
  for(let i=registry.rows.size;i<PUBLIC_STATION_LIMIT;i++){now+=2000;await registry.register(data,'different-ip-'+i);}
  await assert.rejects(()=>registry.register(data,'192.0.2.2'),e=>e.status===503);
  const broken={prepare(){throw Error('quota');}};const unavailable=new PublicRegistry(broken,'secret');await assert.rejects(()=>unavailable.register(data,'ip'),e=>e.status===503);assert.equal(unavailable.rows.size,0);
  const concurrent=new PublicRegistry(d1(t),'secret');const results=await Promise.allSettled([concurrent.register(data,'same-ip'),concurrent.register(data,'same-ip')]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
});
test('public participants work even with the legacy registry in SQLite quota fallback',async t=>{
  const old={...data,id:'mk-001'};delete old.consent;
  const store=d1(t),service=new ObservationService(memoryRegistry(JSON.stringify([{station:old,tokenHash:hash('legacy-key')}])),{PUBLIC_REGISTRY_DB:store,ADMIN_TOKEN:'secret'},{readOnly:true});
  const created=await service.fetch(new Request('https://test/api/v1/stations/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}));assert.equal(created.status,201);
  const {station,token}=await created.json();const session=await service.fetch(new Request(`https://test/api/v1/stations/${station.id}/session`,{headers:{Authorization:'Bearer '+token}}));assert.equal(session.status,200);assert.ok((await session.json()).nextSequence>0);
  const legacy=await service.fetch(new Request('https://test/api/v1/stations/mk-001/session',{headers:{Authorization:'Bearer legacy-key'}}));assert.equal(legacy.status,200);
});
test('public API CORS supports external clients with Authorization but does not use cookies',()=>{
  const response=apiPreflight(new Request('https://test/api/v1/stations/pub-id/samples',{method:'OPTIONS'}));assert.equal(response.status,204);assert.equal(response.headers.get('Access-Control-Allow-Origin'),'*');assert.match(response.headers.get('Access-Control-Allow-Headers'),/Authorization/);assert.equal(response.headers.get('Access-Control-Allow-Credentials'),null);
  assert.equal(apiPreflight(new Request('https://test/ws',{method:'OPTIONS'})),null);assert.equal(withApiCors(Response.json({error:'denied'},{status:401})).status,401);
});
