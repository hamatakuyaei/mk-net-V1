import test from 'node:test';
import assert from 'node:assert/strict';
import {validateBatch} from '../shared/validation.js';
test('sensor switches reject in-flight data from the previous model; TR package and legacy clients remain compatible',()=>{
  const now=Date.now(),station={sampleRate:120,sensor:{model:'ADXL335',rangeG:3}};
  const batch={sequence:0,startedAt:now-1000,sampleRate:120,unit:'gal',samples:[[0,0,980.665]]};
  assert.equal(validateBatch({...batch,sensorModel:'ADXL335'},station,now).samples.length,1);
  assert.throws(()=>validateBatch({...batch,sensorModel:'LSM6DSV16XTR'},station,now),/sensor model differs/);
  const lsm={...station,sensor:{model:'LSM6DSV16X',rangeG:2}};
  assert.equal(validateBatch({...batch,sensorModel:'LSM6DSV16XTR'},lsm,now).samples.length,1);
  assert.equal(validateBatch(batch,lsm,now).samples.length,1);
});
