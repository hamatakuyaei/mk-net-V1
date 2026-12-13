import {validateStation} from '../shared/validation.js';
export function memoryRegistry(serialized){
  const data=JSON.parse(serialized||'null');
  if(!Array.isArray(data)||!data.length||data.length>100)throw Error('station registry snapshot required');
  const rows=data.map(r=>{const station=validateStation(r.station);if(!/^[a-f0-9]{64}$/.test(r.tokenHash))throw Error('invalid snapshot credential');return {id:station.id,metadata:JSON.stringify(station),token_hash:r.tokenHash,status:null};});
  const unavailable=()=>{throw Object.assign(Error('storage quota exceeded; registry is read only'),{status:503});};
  return {exec:unavailable,prepare:query=>({
    all:(...args)=>query==='SELECT * FROM stations ORDER BY id'?rows:query==='SELECT id FROM stations'?rows.map(r=>({id:r.id})):[],
    get:(...args)=>query.startsWith('SELECT * FROM stations WHERE id=')||query.startsWith('SELECT id FROM stations WHERE id=')?rows.find(r=>r.id===args[0]):query.startsWith('SELECT count(*) n FROM stations')?{n:rows.length}:query.startsWith('SELECT count(*) n FROM subscriptions')?{n:0}:undefined,
    run:unavailable
  }),transaction:unavailable};
}
