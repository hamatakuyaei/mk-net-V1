import {test} from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import webpush from 'web-push';import {openStore} from '../server/store.js';import {createPush} from '../server/push.js';
test('threshold push suppresses warmup, demos, clipping and repeats; rearms below threshold',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mk-push-')),db=openStore(dir),keys=webpush.generateVAPIDKeys(),sent=[];
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  db.prepare('INSERT INTO subscriptions(id,token_hash,station_id,threshold,body) VALUES(?,?,?,?,?)').run('test','hash','mk-001',2.5,JSON.stringify({endpoint:'https://fcm.googleapis.com/test',keys:{}}));
  const push=createPush(db,{VAPID_PUBLIC_KEY:keys.publicKey,VAPID_PRIVATE_KEY:keys.privateKey,VAPID_SUBJECT:'mailto:test@example.com'},async(s,p)=>{sent.push(JSON.parse(p));});
  const station={id:'mk-001',name:'Test'},status={online:true,ready:true,clipped:false,intensity:3,class:'3'};
  await push.notify(station,{...status,ready:false});await push.notify({...station,demo:true},status);await push.notify(station,{...status,clipped:true});assert.equal(sent.length,0);
  await push.notify(station,status);await push.notify(station,status);assert.equal(sent.length,1);assert.match(sent[0].body,/Test/);
  await push.notify(station,{...status,intensity:2});await push.notify(station,status);assert.equal(sent.length,1);
  db.prepare('UPDATE subscriptions SET last_sent=0').run();await push.notify(station,status);assert.equal(sent.length,2);
  db.prepare('UPDATE subscriptions SET last_sent=0,above=0').run();
  const expired=createPush(db,{VAPID_PUBLIC_KEY:keys.publicKey,VAPID_PRIVATE_KEY:keys.privateKey,VAPID_SUBJECT:'mailto:test@example.com'},async()=>{throw {statusCode:410};});
  await expired.notify(station,status);assert.equal(db.prepare('SELECT count(*) n FROM subscriptions').get().n,0);
});
