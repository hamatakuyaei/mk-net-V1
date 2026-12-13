import {WebSocket} from 'ws';
const base=process.env.PUBLIC_URL||process.env.PUBLIC_BASE_URL||'https://mk-net-origin.nittc.jp';
for(const path of ['/api/v1/health','/api/v1/config','/api/v1/stations','/api/v1/stations/mk-001/waveform?seconds=2']){
  const r=await fetch(base+path,{signal:AbortSignal.timeout(15000)});if(!r.ok)throw Error(path+': '+r.status);const data=await r.json();console.log(path, r.status, path.includes('waveform')?`${data.batches.length} batches`:'OK');
}
const bad=await fetch(base+'/api/v1/stations/mk-001/samples',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});if(bad.status!==401)throw Error('Upload auth failed');console.log('Unauthenticated upload: 401 OK');
const socket=new WebSocket(base.replace(/^http/,'ws')+'/ws?station=mk-001');
const timer=setTimeout(()=>{console.error('WebSocket timeout');socket.terminate();process.exitCode=1;},12000);
socket.on('error',e=>{clearTimeout(timer);console.error(e.message);process.exitCode=1;});
socket.on('message',data=>{const m=JSON.parse(data);if(m.type==='samples'){console.log(`Public WebSocket: ${m.stationId}, ${m.batch.samples.length} samples, ready=${m.status.ready}`);clearTimeout(timer);socket.close(1000,'verification complete');setTimeout(()=>socket.terminate(),500).unref();}});
