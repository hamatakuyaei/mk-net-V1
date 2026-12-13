import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

function serviceWorker(){
  const handlers={},deleted=[],cached=new Map([['/','shell'],['/offline.html','offline'],['/assets/app.js','javascript']]);
  const cache={match:async path=>cached.get(path),addAll:async paths=>{assert.ok(paths.includes('/assets/app.js'));}};
  let claimed=false,skipped=false;
  const source=readFileSync('web/public/sw.js','utf8').replace('__BUILD_ID__','test').replace('__PRECACHE_MANIFEST__',JSON.stringify(['/','/offline.html','/assets/app.js']));
  runInNewContext(source,{URL,Response,location:{origin:'https://mk.example'},fetch:async()=>{throw Error('offline');},caches:{open:async()=>cache,keys:async()=>['mk-net-shell-old','mk-net-shell-test','other-app'],delete:async key=>deleted.push(key)},self:{addEventListener:(type,handler)=>handlers[type]=handler,skipWaiting:()=>{skipped=true;},clients:{claim:()=>{claimed=true;}}}});
  const request=(path,mode='cors')=>{let response;handlers.fetch({request:{url:'https://mk.example'+path,method:'GET',mode},respondWith:value=>{response=value;}});return response;};
  return {handlers,request,deleted,get claimed(){return claimed;},get skipped(){return skipped;}};
}
test('PWA installs the complete shell and activation preserves unrelated caches',async()=>{
  const sw=serviceWorker();let completion;const event={waitUntil:p=>completion=p};
  sw.handlers.install(event);await completion;assert.equal(sw.skipped,true);
  sw.handlers.activate(event);await completion;assert.deepEqual(sw.deleted,['mk-net-shell-old']);assert.equal(sw.claimed,true);
});
test('offline navigation has a shell and fallback; private pages and telemetry never enter cache',async()=>{
  const sw=serviceWorker();assert.equal(await sw.request('/','navigate'),'shell');
  assert.equal(await sw.request('/account/','navigate'),'offline');
  assert.equal(await sw.request('/assets/app.js'),'javascript');
  for(const path of ['/api/v1/stations','/api/v1/account','/internal/registry','/relay/test','/ws','/unknown.json'])assert.equal(sw.request(path),undefined);
});
