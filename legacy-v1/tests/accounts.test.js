import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {accountApi} from '../worker/accounts.js';
import {registryApi,readBody} from '../worker/registry-api.js';
import {PublicRegistry} from '../worker/public-registry.js';
import {ObservationService} from '../worker/observation-service.js';
import {hash} from '../shared/security.js';
const origin='https://registry.test';
const station={name:'テスト地震計',latitude:0,longitude:0,sampleRate:120,sensor:{model:'LSM6DSV16X',rangeG:2,resolutionBits:16,noiseDensityUgSqrtHz:60,accuracyMg:null,specificationNote:'条件付きの公称値'},installation:'床面に固定',locationLabel:'テスト地域',groundAmplification:1.5,groundAmplificationSource:'テスト資料',notes:'公開する備考',demo:true};
function fixture(t){
  const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
  for(const name of ['0001_public_registry.sql','0002_accounts.sql'])sql.exec(readFileSync(new URL('../worker/migrations/'+name,import.meta.url),'utf8'));
  const store={prepare(query){let args=[];return {query,bind(...a){args=a;return this;},all:async()=>({results:sql.prepare(query).all(...args)}),run:async()=>({meta:{changes:sql.prepare(query).run(...args).changes}})};},async batch(statements){sql.exec('BEGIN');try{const rows=[];for(const s of statements)rows.push(await s.run());sql.exec('COMMIT');return rows;}catch(e){sql.exec('ROLLBACK');throw e;}}};
  const env={ADMIN_TOKEN:'a'.repeat(40),ORIGIN_SECRET:'internal-secret',PUBLIC_REGISTRY_DB:store},mail=[],events=[];
  const metadata=new PublicRegistry(store,env.ADMIN_TOKEN);
  const local=new DatabaseSync(':memory:');t.after(()=>local.close());
  const service=new ObservationService(local,env,{publicRegistry:metadata,broadcast:m=>events.push(m)});
  const options={readBody,sendCode:async(email,code)=>mail.push({email,code}),syncRegistry:async()=>{metadata.nextRefresh=0;await metadata.refresh();return true;}};
  const request=(path,method='GET',body,cookie,extra={})=>new Request(origin+'/api/v1/'+path,{method,headers:{Origin:origin,'X-MK-Request':'1','Content-Type':'application/json','CF-Connecting-IP':'192.0.2.1',...(cookie?{Cookie:cookie}:{}),...extra},...(body?{body:JSON.stringify(body)}:{})});
  const call=(path,method,body,cookie,extra)=>accountApi(request(path,method,body,cookie,extra),env,options);
  async function login(email){const start=await call('auth/start','POST',{email,consent:true});assert.equal(start.status,202);const {challengeId}=await start.json();const verify=await call('auth/verify','POST',{challengeId,code:mail.at(-1).code});assert.equal(verify.status,200);return verify.headers.get('set-cookie').split(';')[0];}
  const live=(path,body,key)=>service.fetch(new Request('https://origin.test/api/v1'+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},...(body?{body:JSON.stringify(body)}:{})}));
  return {sql,store,env,mail,call,login,options,request,metadata,service,local,live,events};
}

test('Worker sends mail directly without a live origin and rejects upstream redirects',async t=>{
  const f=fixture(t);f.env.REALTIME_BASE_URL='https://origin.test';
  Object.assign(f.env,{SCW_SECRET_KEY:'test-provider-secret',SCW_PROJECT_ID:'test-project',MAIL_FROM:'noreply@example.test'});
  const originalFetch=globalThis.fetch;t.after(()=>{globalThis.fetch=originalFetch;});
  let status=200,calls=[];
  globalThis.fetch=async(url,init)=>{
    // Workers throws before networking for redirect:error, unlike Node's fetch.
    assert.equal(init.redirect,'manual');
    if(new URL(url).hostname==='api.scaleway.com'){
      assert.equal(init.headers['X-Auth-Token'],'test-provider-secret');
      const body=JSON.parse(init.body);assert.equal(body.project_id,'test-project');assert.equal(body.from.email,'noreply@example.test');assert.match(body.text,/\d{8}/);assert.equal(body.to.length,1);
    }else assert.equal(init.headers.Authorization,'Bearer internal-secret');
    calls.push(new URL(url).pathname);return new Response(JSON.stringify({emails:[{id:'provider-message',status:'new'}]}),{status,headers:status===302?{Location:'https://other.test'}:{}});
  };
  assert.equal((await registryApi(f.request('auth/start','POST',{email:'bridge@example.test',consent:true}),f.env)).status,202);
  assert.deepEqual(calls,['/transactional-email/v1alpha1/regions/fr-par/emails']);
  status=302;
  assert.equal((await registryApi(f.request('auth/start','POST',{email:'redirect@example.test',consent:true}),f.env)).status,503);
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM login_challenges WHERE email=?').get('redirect@example.test').n,0);
  const cookie=await f.login('owner@example.test');status=200;
  const created=await registryApi(f.request('account/stations','POST',station,cookie),f.env);
  assert.equal(created.status,201);assert.equal((await created.json()).synced,true);
  status=302;
  const second=await registryApi(f.request('account/stations','POST',station,cookie),f.env);
  assert.equal((await second.json()).synced,false);
  assert.equal(calls.filter(p=>p==='/internal/registry-sync').length,2);
});
test('email verification is one-use, attempt-bounded, rate-limited and stores only hashed session secrets',async t=>{
  const f=fixture(t);
  assert.equal((await f.call('auth/start','POST',{email:'bad\nmail',consent:true})).status,400);
  assert.equal((await f.call('auth/start','POST',{email:'a@example.test',consent:true},null,{Origin:'https://evil.test'})).status,403);
  const r=await f.call('auth/start','POST',{email:'USER@EXAMPLE.TEST',consent:true});const {challengeId}=await r.json();const code=f.mail[0].code;
  assert.equal(f.mail[0].email,'user@example.test');assert.notEqual(f.sql.prepare('SELECT code_hash FROM login_challenges').get().code_hash,code);
  assert.equal((await f.call('auth/start','POST',{email:'user@example.test',consent:true})).status,429);
  const results=await Promise.all([1,2].map(()=>f.call('auth/verify','POST',{challengeId,code})));assert.deepEqual(results.map(r=>r.status).sort(),[200,401]);
  const success=results.find(r=>r.status===200),header=success.headers.get('set-cookie');assert.match(header,/HttpOnly/);assert.match(header,/Secure/);assert.match(header,/SameSite=Strict/);
  const cookie=header.split(';')[0],plain=cookie.split('=')[1];assert.equal(f.sql.prepare('SELECT token_hash FROM user_sessions').get().token_hash,hash(plain));
  assert.equal((await (await f.call('auth/session','GET',null,cookie)).json()).user.email,'user@example.test');
  assert.equal((await f.call('auth/session','DELETE',null,cookie)).status,200);assert.equal((await (await f.call('auth/session','GET',null,cookie)).json()).user,null);
  const bad=await f.call('auth/start','POST',{email:'other@example.test',consent:true}),id=(await bad.json()).challengeId,real=f.mail.at(-1).code,wrong=real==='00000000'?'11111111':'00000000';
  for(let n=0;n<5;n++)assert.equal((await f.call('auth/verify','POST',{challengeId:id,code:wrong})).status,401);
  assert.equal((await f.call('auth/verify','POST',{challengeId:id,code:real})).status,401);
});
test('one verified user owns multiple instruments; private, published, key rotation and deletion apply to live APIs',async t=>{
  const f=fixture(t),a=await f.login('owner@example.test'),b=await f.login('other@example.test');
  assert.equal((await f.call('account/stations','POST',station)).status,401);
  const response=await f.call('account/stations','POST',station,a);assert.equal(response.status,201);const one=await response.json(),id=one.station.id;
  assert.equal(one.isPublic,false);assert.equal(one.station.groundAmplification,1.5);assert.equal(one.station.notes,station.notes);
  assert.equal((await f.call('account/stations','POST',{...station,name:'2台目'},a)).status,201);
  assert.equal((await (await f.call('account/stations','GET',null,a)).json()).stations.length,2);
  assert.equal((await (await f.call('account/stations','GET',null,b)).json()).stations.length,0);
  assert.equal((await f.call('account/stations/'+id,'PUT',{...station,isPublic:true,consent:true},b)).status,404);
  assert.equal((await f.call('account/stations/'+id,'DELETE',null,b)).status,404);
  assert.equal((await f.call('account/stations/'+id+'/key','POST',null,b)).status,404);
  assert.equal(f.service.list().length,0);
  const batch={sequence:0,startedAt:Date.now()-1000,sampleRate:120,unit:'gal',samples:Array.from({length:120},()=>[0,0,980])};
  assert.equal((await f.live('/stations/'+id+'/samples',batch,one.token)).status,202);assert.equal(f.events.filter(e=>e.type==='samples').length,0);
  assert.equal((await f.live('/stations/'+id+'/latest')).status,404);assert.equal((await f.live('/stations/'+id+'/waveform')).status,404);
  assert.equal((await f.call('account/stations/'+id,'PUT',{...station,isPublic:true,consent:false},a)).status,400);
  assert.equal((await f.call('account/stations/'+id,'PUT',{...station,isPublic:true,consent:true},a)).status,200);
  assert.equal(f.service.list().length,1);assert.ok(!JSON.stringify(f.service.list()).includes('owner@example.test'));assert.ok(!JSON.stringify(f.service.list()).includes(one.token));
  assert.equal((await f.live('/stations/'+id+'/waveform')).status,200);
  const rotated=await (await f.call('account/stations/'+id+'/key','POST',null,a)).json();
  assert.equal((await f.live('/stations/'+id+'/session',null,one.token)).status,401);assert.equal((await f.live('/stations/'+id+'/session',null,rotated.token)).status,200);
  assert.equal((await f.call('account/stations/'+id,'PUT',{...station,isPublic:false},a)).status,200);assert.equal(f.service.list().length,0);assert.equal((await f.live('/stations/'+id+'/waveform')).status,404);
  assert.equal((await f.call('account/stations/'+id,'DELETE',null,a)).status,200);assert.equal((await f.live('/stations/'+id+'/session',null,rotated.token)).status,401);
  assert.equal(f.local.prepare('SELECT COUNT(*) n FROM batches').get().n,0);
});
test('removed station claim API rejects valid device keys; expired codes and mail failures remain safe',async t=>{
  const f=fixture(t),a=await f.login('owner@example.test');
  const legacy={...station,id:'mk-001'};f.env.STATION_REGISTRY_SNAPSHOT=JSON.stringify([{station:legacy,tokenHash:hash('original-key')}]);
  assert.equal((await f.call('account/stations/claim','POST',{stationId:'mk-001',token:'original-key'},a)).status,404);
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM participant_stations').get().n,0);
  const owner=f.sql.prepare('SELECT id FROM users WHERE email=?').get('owner@example.test').id;
  f.sql.prepare('INSERT INTO participant_stations(id,metadata,token_hash,registered_by_hash,registered_day,created_at,owner_id) VALUES(?,?,?,?,?,?,?)').run('mk-001',JSON.stringify(legacy),hash('original-key'),hash(owner),'2026-10-22',Date.now(),owner);
  assert.equal((await f.call('account/stations/claim','POST',{stationId:'mk-001',token:'original-key'},a)).status,404);
  await f.call('account/stations/mk-001','DELETE',null,a);
  const snapshot=await registryApi(new Request(origin+'/internal/registry',{headers:{Authorization:'Bearer internal-secret'}}),f.env);assert.equal((await snapshot.json()).rows.length,0);
  const r=await f.call('auth/start','POST',{email:'expired@example.test',consent:true}),id=(await r.json()).challengeId;
  f.sql.prepare('UPDATE login_challenges SET expires_at=0 WHERE id=?').run(id);assert.equal((await f.call('auth/verify','POST',{challengeId:id,code:f.mail.at(-1).code})).status,401);
  f.options.sendCode=async()=>{throw Error('SMTP failed');};assert.equal((await f.call('auth/start','POST',{email:'failed@example.test',consent:true})).status,503);
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM users WHERE email=?').get('failed@example.test').n,0);
});

test('per-account capacity is enforced by the database and expired sessions cannot manage stations',async t=>{
  const f=fixture(t),cookie=await f.login('capacity@example.test');
  for(let n=0;n<20;n++)assert.equal((await f.call('account/stations','POST',{...station,name:'地震計'+n},cookie)).status,201);
  assert.equal((await f.call('account/stations','POST',station,cookie)).status,409);
  f.sql.prepare('UPDATE user_sessions SET expires_at=0').run();assert.equal((await f.call('account/stations','GET',null,cookie)).status,401);
});
