import {test} from 'node:test';
import assert from 'node:assert/strict';
import {announcement,shouldAnnounce,setupEarthquakeAudio} from '../web/earthquake-audio.js';
import {rememberEvent} from '../web/p2p.js';
const now=Date.parse('2026-10-31T10:00:00+09:00');
const event={id:'quake1',code:551,time:'2026/10/31 10:00:00',earthquake:{maxScale:45,hypocenter:{name:'東京湾'}}};
test('new socket and recovery bulletins update once; initial history and stale data stay silent',()=>{
  const events=new Map();
  assert.equal(rememberEvent(events,event),true);
  assert.equal(shouldAnnounce(event,{history:true,now}),false);
  assert.equal(shouldAnnounce(event,{now}),true);
  assert.equal(rememberEvent(events,{...event}),false);
  const recovery={...event,id:'missed-on-socket'};
  assert.equal(rememberEvent(events,recovery),true);
  assert.equal(shouldAnnounce(recovery,{history:true,initialized:true,now}),true);
  assert.equal(shouldAnnounce(event,{initialized:true,now:now+180000}),false);
  assert.equal(shouldAnnounce({...event,time:'invalid'},{now}),false);
});
test('spoken information labels training, intensity, warning and cancellation',()=>{
  assert.match(announcement({...event,test:true}),/訓練です。地震情報。東京湾。最大震度5弱/);
  assert.match(announcement({code:556,time:event.time,cancelled:true}),/取消/);
  assert.match(announcement({code:552,time:event.time,cancelled:true}),/解除/);
});
test('audio requires explicit enable, can stop, and warnings interrupt the queue',()=>{
  const spoken=[],attrs={},status={},button={setAttribute:(k,v)=>attrs[k]=v};let cancelled=0;
  const host={speechSynthesis:{cancel:()=>cancelled++,speak:u=>spoken.push(u)},SpeechSynthesisUtterance:class {constructor(text){this.text=text;}}};
  const read=setupEarthquakeAudio(button,status,host);
  read(event);assert.equal(spoken.length,0);
  button.onclick();assert.equal(attrs['aria-pressed'],'true');assert.equal(spoken[0].lang,'ja-JP');
  read(event);assert.match(spoken.at(-1).text,/東京湾/);
  read({code:556,time:event.time,cancelled:true});assert.equal(cancelled,2);
  button.onclick();read(event);assert.equal(attrs['aria-pressed'],'false');assert.equal(spoken.length,3);
});
test('unsupported speech does not break earthquake reception',()=>{
  const button={},status={};const read=setupEarthquakeAudio(button,status,{});
  assert.equal(button.disabled,true);assert.doesNotThrow(()=>read(event));
});
