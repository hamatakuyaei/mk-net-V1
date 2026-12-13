import {test} from 'node:test';
import assert from 'node:assert/strict';
import {calculateIntensity,response,roundIntensity,intensityClass} from '../shared/intensity.js';
test('constant acceleration and gravity produce no seismic intensity',()=>{
  const r=calculateIntensity(Array.from({length:8192},()=>[3,-2,980.665]),128);
  assert.equal(r.intensity,null);assert.ok(r.aGal<1e-8);
});
test('1Hz circular motion has analytical constant filtered vector amplitude',()=>{
  // Orthogonal equal sine/cosine: vector amplitude is A*F(1Hz) at every sample.
  const A=100,fs=128;
  const samples=Array.from({length:8192},(_,i)=>[A*Math.sin(2*Math.PI*i/fs),A*Math.cos(2*Math.PI*i/fs),980.665]);
  const r=calculateIntensity(samples,fs);
  assert.ok(Math.abs(r.aGal-A*response(1))<1e-7);
  assert.equal(r.intensity,roundIntensity(2*Math.log10(A*response(1))+.94));
});
test('a tenfold amplitude increase raises intensity by 2',()=>{
  const signal=A=>Array.from({length:8192},(_,i)=>[A*Math.sin(2*Math.PI*i/128),0,0]);
  const small=calculateIntensity(signal(10),128),large=calculateIntensity(signal(100),128);
  assert.ok(Math.abs(large.intensity-small.intensity-2)<1e-9);
});
test('JMA filter values, rounding and class boundaries',()=>{
  assert.equal(response(0),0);assert.ok(Math.abs(response(1)-.996368840177244)<1e-12);
  assert.equal(roundIntensity(4.499),4.5);assert.equal(roundIntensity(4.494),4.4);
  assert.equal(intensityClass(.4),'0');assert.equal(intensityClass(.5),'1');
  for(const [v,c] of [[4.5,'5弱'],[5,'5強'],[5.5,'6弱'],[6,'6強'],[6.5,'7']])assert.equal(intensityClass(v),c);
});
