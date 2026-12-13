import test from 'node:test';
import assert from 'node:assert/strict';
import { locatePoints,p2pScale,validCoordinate } from '../web/earthquake.js';
test('P2P locations match exact normalized station names within prefecture only',()=>{
  const catalog=[{name:'札幌中央区北２条',pref:1,lat:43.06,lon:141.33},{name:'府中市宮西町',pref:13,lat:35.67,lon:139.48}];
  const points=[{addr:'札幌中央区北2条＊',pref:'北海道',scale:10,isArea:false},{addr:'府中市宮西町',pref:'広島県',scale:20,isArea:false},{addr:'札幌中央区',pref:'北海道',scale:30,isArea:false},{addr:'石狩地方中部',pref:'北海道',scale:40,isArea:true}];
  const result=locatePoints(points,catalog);
  assert.deepEqual(result[0].coordinates,[43.06,141.33]);
  assert.ok(result.slice(1).every(p=>p.coordinates===null));
});
test('ambiguous stations and unavailable hypocenters never get guessed coordinates',()=>{
  const duplicate={name:'同名地点',pref:13,lat:35,lon:139};
  assert.equal(locatePoints([{addr:'同名地点',pref:'東京都',scale:10}],[duplicate,{...duplicate,lat:36}])[0].coordinates,null);
  assert.equal(validCoordinate(-200,-200),false);
  assert.equal(validCoordinate(undefined,139),false);
  assert.equal(validCoordinate(35.6,139.3),true);
});
test('estimated intensity and missing intensity remain distinct from measured values',()=>{
  assert.equal(p2pScale(46),'5弱以上（推定）');
  assert.equal(p2pScale(-1),'不明');
  assert.equal(p2pScale(99),'不明');
  assert.equal(p2pScale(45),'5弱');
});
