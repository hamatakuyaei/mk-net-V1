import {test} from 'node:test';import assert from 'node:assert/strict';
import {Engine} from '../server/engine.js';
import {parseSerialSample,SampleBatcher} from '../scripts/serial-protocol.js';
import {validateSubscription} from '../server/push.js';
test('missing packet resets intensity accumulation',()=>{
  const e=new Engine(),s={id:'test',sampleRate:120,sensor:{rangeG:2}};
  const b={sequence:0,startedAt:Date.now()-1000,samples:Array.from({length:120},()=>[0,0,980])};
  e.ingest(s,b);const result=e.ingest(s,{...b,sequence:2,startedAt:b.startedAt+2000});
  assert.equal(result.gap,true);assert.equal(e.states.get('test').samples.length,120);assert.equal(result.ready,false);
});
test('serial timestamp gap discards incomplete batch',()=>{
  const emitted=[],batcher=new SampleBatcher(120,b=>emitted.push(b));
  for(let i=0;i<240;i++){if(i===50)continue;batcher.add({index:i,us:Math.round(i*1e6/120),x:0,y:0,z:980});}
  assert.equal(emitted.length,1);assert.equal(emitted[0].samples.length,120);
  assert.equal(parseSerialSample('I2C scanner'),null);
});
test('push endpoint rejects internal and arbitrary URLs',()=>{
  for(const endpoint of ['http://127.0.0.1/test','https://localhost/test','https://example.com/test','https://fcm.googleapis.com.attacker.test/'])assert.throws(()=>validateSubscription({endpoint,keys:{p256dh:'x'.repeat(87),auth:'x'.repeat(22)}}));
});
test('sensor ODR tolerance is resampled to contiguous UTC batches',()=>{
  const batches=[],batcher=new SampleBatcher(120,b=>batches.push(b));
  for(let i=0;i<500;i++){const us=Math.round(i*8602);batcher.add({index:i,us,x:us/1e6,y:0,z:980});}
  assert.ok(batches.length>=4);
  assert.ok(Math.abs(batches[1].startedAt-batches[0].startedAt-1000)<.01);
  assert.ok(Math.abs(batches[1].samples[10][0]-130/120)<1e-6);
});
