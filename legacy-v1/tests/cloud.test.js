import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {ObservationService} from '../worker/observation-service.js';
import {hash} from '../shared/security.js';
import {memoryRegistry} from '../worker/memory-registry.js';
const station={id:'cloud-test',name:'Cloud test',latitude:35,longitude:139,sampleRate:120,sensor:{model:'LSM6DSV16X',rangeG:2,resolutionBits:16,noiseDensityUgSqrtHz:null},installation:'test',demo:true};
function setup(){
  const db=new DatabaseSync(':memory:');
  db.transaction=fn=>{db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
  const events=[],env={ADMIN_TOKEN:'a'.repeat(40)},options={broadcast:m=>events.push(m)};
  const service=new ObservationService(db,env,options);
  const req=(service,path,body,secret,method=body?'POST':'GET')=>service.fetch(new Request('https://test/api/v1'+path,{method,headers:{'Content-Type':'application/json',...(secret?{Authorization:`Bearer ${secret}`}:{})},...(body?{body:JSON.stringify(body)}:{})}));
  return {db,service,req,env,options,events};
}
test('cloud keeps waveforms only in memory and skips reserved sequences after restart',async t=>{
  const {db,service,req,env,options,events}=setup();t.after(()=>db.close());
  const imported={stations:[{station,tokenHash:hash('station-secret')}]};
  assert.equal((await req(service,'/admin/import',imported,'bad')).status,401);
  assert.equal((await req(service,'/admin/import',imported,env.ADMIN_TOKEN)).status,201);
  assert.equal((await req(service,'/admin/import',imported,env.ADMIN_TOKEN)).status,400);
  const list=await (await req(service,'/stations')).json();assert.equal(list.stations[0].tokenHash,undefined);assert.equal(list.stations[0].status.online,false);
  assert.equal((await req(service,`/stations/${station.id}/session`,null,'bad')).status,401);
  assert.equal((await (await req(service,`/stations/${station.id}/session`,null,'station-secret')).json()).nextSequence,0);
  const now=Date.now();
  const batch=i=>({sequence:i,startedAt:now-61000+i*1000,sampleRate:120,unit:'gal',samples:Array.from({length:120},(_,j)=>[Math.sin((i*120+j)/120*Math.PI*2),0,980])});
  for(let i=0;i<60;i++)assert.equal((await req(service,`/stations/${station.id}/samples`,batch(i),'station-secret')).status,202);
  assert.equal(service.engine.summary(station.id).ready,true);
  assert.equal(db.prepare('SELECT count(*) n FROM batches').get().n,0);
  assert.equal(db.prepare('SELECT status FROM stations WHERE id=?').get(station.id).status,null);
  assert.equal(db.prepare('SELECT next_sequence FROM ingest_checkpoints').get().next_sequence,1024);
  assert.ok(db.prepare('SELECT total_changes() n').get().n<10,'60 uploads must not cause 60 persistent writes');
  assert.ok((await (await req(service,`/stations/${station.id}/waveform?seconds=30`)).json()).batches.length>0);
  assert.equal((await req(service,`/stations/${station.id}/samples`,batch(59),'station-secret')).status,409);
  assert.equal((await req(service,`/stations/${station.id}/samples`,batch(60),'wrong')).status,401);
  const restarted=new ObservationService(db,env,options);
  assert.deepEqual((await (await req(restarted,`/stations/${station.id}/waveform`)).json()).batches,[]);
  assert.equal((await (await req(restarted,'/stations')).json()).stations[0].status.online,false);
  const rejected=await req(restarted,`/stations/${station.id}/samples`,batch(60),'station-secret');assert.equal(rejected.status,409);assert.equal((await rejected.json()).lastSequence,1023);
  assert.equal((await (await req(restarted,`/stations/${station.id}/session`,null,'station-secret')).json()).nextSequence,1024);
  const result=await req(restarted,`/stations/${station.id}/samples`,{...batch(60),sequence:1024},'station-secret');assert.equal(result.status,202);
  const status=(await result.json()).status;assert.equal(status.ready,false);assert.equal(status.gap,false);
  assert.equal((await (await req(restarted,`/stations/${station.id}/session`,null,'station-secret')).json()).nextSequence,1025);
  assert.ok(events.some(e=>e.type==='samples'&&e.batch.samples.length===120));
  const gap=await req(restarted,`/stations/${station.id}/samples`,{...batch(62),sequence:1026,startedAt:now+1000},'station-secret');assert.equal((await gap.json()).status.ready,false);
});

test('legacy data only supplies the sequence floor; new samples never extend stored history',async t=>{
  const {db,service,req}=setup();t.after(()=>db.close());
  db.prepare('INSERT INTO stations(id,metadata,token_hash,status) VALUES(?,?,?,?)').run(station.id,JSON.stringify(station),hash('secret'),JSON.stringify({online:true,lastReceived:Date.now(),lastSampleAt:Date.now(),ready:true}));
  const now=Date.now(),old={sequence:99,startedAt:now-2000,sampleRate:120,unit:'gal',samples:Array.from({length:120},()=>[0,0,980])};
  db.prepare('INSERT INTO batches VALUES(?,?,?,?,?)').run(station.id,99,old.startedAt,now-86401000,JSON.stringify(old));
  assert.equal((await (await req(service,`/stations/${station.id}/session`,null,'secret')).json()).nextSequence,100);
  assert.deepEqual((await (await req(service,`/stations/${station.id}/waveform`)).json()).batches,[]);
  assert.equal((await (await req(service,'/stations')).json()).stations[0].status.ready,false);
  assert.equal((await req(service,`/stations/${station.id}/samples`,{...old,sequence:100,startedAt:now-1000},'secret')).status,202);
  assert.equal(db.prepare('SELECT count(*) n FROM batches').get().n,1);
  assert.equal(db.prepare('SELECT next_sequence FROM ingest_checkpoints').get().next_sequence,1124);
  service.clean();assert.equal(db.prepare('SELECT count(*) n FROM batches').get().n,0);
  assert.equal((await (await req(service,`/stations/${station.id}/session`,null,'secret')).json()).nextSequence,101);
});

test('waveform memory expires and cleanup drops the calculation window without losing sequence protection',async t=>{
  const {db,service,req,env}=setup();t.after(()=>db.close());
  const {token}=await (await req(service,'/stations',station,env.ADMIN_TOKEN)).json();
  const now=Date.now(),batch={sequence:0,startedAt:now-1000,sampleRate:120,unit:'gal',samples:Array.from({length:120},()=>[0,0,980])};
  assert.equal((await req(service,`/stations/${station.id}/samples`,batch,token)).status,202);
  t.mock.method(Date,'now',()=>now+121000);
  assert.deepEqual((await (await req(service,`/stations/${station.id}/waveform`)).json()).batches,[]);
  assert.equal((await (await req(service,`/stations/${station.id}/latest`)).json()).batch,null);
  service.clean();assert.equal(service.live.size,0);assert.equal(service.engine.states.size,0);
  assert.equal((await (await req(service,`/stations/${station.id}/session`,null,token)).json()).nextSequence,1);
});
test('cloud rejects invalid uploads, unknown routes, unauthorized deletion and arbitrary push endpoints',async t=>{
  const {db,service,req,env}=setup();t.after(()=>db.close());
  const result=await req(service,'/stations',station,env.ADMIN_TOKEN);const {token}=await result.json();
  assert.equal(result.status,201);
  assert.equal((await req(service,`/stations/${station.id}/samples`,{sequence:0},token)).status,400);
  assert.equal((await req(service,'/missing')).status,404);
  assert.equal((await req(service,'/push/subscriptions/abc',null,'bad','DELETE')).status,401);
  assert.equal((await (await req(service,'/health')).json()).pcRequired,false);
});

test('an exhausted SQLite write quota does not block existing station ingestion, waveform delivery or restart',async t=>{
  const {db,req,env,options}=setup();t.after(()=>db.close());
  db.prepare('INSERT INTO stations(id,metadata,token_hash) VALUES(?,?,?)').run(station.id,JSON.stringify(station),hash('secret'));
  db.exec('DROP TABLE ingest_checkpoints');
  const quota=()=>{throw Error('Exceeded allowed rows written in Durable Objects free tier.');};
  let writesAllowed=false;
  const readOnly={exec:query=>writesAllowed?db.exec(query):quota(),prepare:query=>{const stmt=db.prepare(query);return {get:(...a)=>stmt.get(...a),all:(...a)=>stmt.all(...a),run:(...a)=>writesAllowed?stmt.run(...a):quota()};}};
  const now=Date.now();t.mock.method(Date,'now',()=>now);
  const service=new ObservationService(readOnly,env,options);
  const health=await (await req(service,'/health')).json();assert.equal(health.storageReadOnly,true);assert.equal(health.waveformStorage,'memory');
  const {nextSequence}=await (await req(service,`/stations/${station.id}/session`,null,'secret')).json();assert.ok(Number.isSafeInteger(nextSequence));assert.ok(nextSequence>=now*1024);
  const batch={sequence:nextSequence,startedAt:now-1000,sampleRate:120,unit:'gal',samples:Array.from({length:120},()=>[0,0,980])};
  assert.equal((await req(service,`/stations/${station.id}/samples`,batch,'secret')).status,202);
  assert.equal((await (await req(service,`/stations/${station.id}/waveform`)).json()).batches.length,1);
  assert.equal((await req(service,`/stations/${station.id}/samples`,batch,'secret')).status,409);
  assert.doesNotThrow(()=>service.clean());
  t.mock.method(Date,'now',()=>now+1000);
  const restarted=new ObservationService(readOnly,env,options);
  const next=(await (await req(restarted,`/stations/${station.id}/session`,null,'secret')).json()).nextSequence;assert.ok(next>nextSequence);
  assert.equal((await req(restarted,`/stations/${station.id}/samples`,batch,'secret')).status,409);
  assert.equal(db.prepare('SELECT count(*) n FROM batches').get().n,0);
  assert.doesNotThrow(()=>restarted.resumeStorage());assert.equal(restarted.storageReadOnly,true);
  writesAllowed=true;restarted.resumeStorage();assert.equal(restarted.storageReadOnly,false);
  assert.ok(db.prepare('SELECT next_sequence FROM ingest_checkpoints').get().next_sequence>next);
  assert.equal(db.prepare('SELECT count(*) n FROM batches').get().n,0);
});

test('secret registry fallback needs no SQLite access and never exposes its credential hash',async t=>{
  const {db,req,env,options}=setup();t.after(()=>db.close());
  const registry=memoryRegistry(JSON.stringify([{station,tokenHash:hash('offline-secret')}]));
  const service=new ObservationService(registry,env,{...options,readOnly:true});
  const list=await (await req(service,'/stations')).json();assert.equal(list.stations[0].id,station.id);assert.equal(list.stations[0].token_hash,undefined);assert.equal(list.stations[0].tokenHash,undefined);
  assert.equal((await req(service,`/stations/${station.id}/session`,null,'wrong')).status,401);
  const {nextSequence}=await (await req(service,`/stations/${station.id}/session`,null,'offline-secret')).json();
  const batch={sequence:nextSequence,startedAt:Date.now()-1000,sampleRate:120,unit:'gal',samples:Array.from({length:120},()=>[0,0,980])};
  assert.equal((await req(service,`/stations/${station.id}/samples`,batch,'offline-secret')).status,202);
  assert.equal((await (await req(service,`/stations/${station.id}/latest`)).json()).batch.sequence,nextSequence);
  assert.equal((await (await req(service,`/stations/${station.id}/waveform`)).json()).batches.length,1);
  assert.doesNotThrow(()=>service.clean());assert.doesNotThrow(()=>service.resumeStorage());
  assert.equal(service.storageReadOnly,true);
  assert.throws(()=>memoryRegistry(JSON.stringify([{station,tokenHash:'invalid'}])));
});
