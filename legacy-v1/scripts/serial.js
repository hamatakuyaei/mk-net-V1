import { SerialPort } from 'serialport';
import { parseSerialSample, SampleBatcher } from './serial-protocol.js';
if(!process.env.STATION_TOKEN) throw new Error('Run npm run station:init first');
const port=new SerialPort({path:process.env.SERIAL_PORT||'COM8',baudRate:Number(process.env.SERIAL_BAUD||460800),autoOpen:false,rtscts:false});
const base=process.env.API_BASE||'http://127.0.0.1:3000', id=process.env.STATION_ID||'mk-001';
const headers={'Content-Type':'application/json',Authorization:`Bearer ${process.env.STATION_TOKEN}`,...(process.env.ORIGIN_SECRET?{'X-MK-Origin-Secret':process.env.ORIGIN_SECRET}:{})};
const latest=await fetch(`${base}/api/v1/stations/${id}/latest`,{headers}).then(r=>r.json());
let sequence=(latest.batch?.sequence??-1)+1, queue=[],sending=false,buffer='',lastSample=Date.now(),lastBatch=Date.now(),resetting=false;
const batcher=new SampleBatcher(120,b=>{lastBatch=Date.now();queue.push({...b,sequence:sequence++});if(queue.length>10){queue.shift();console.warn('Upload queue full: data gap');}void drain();});
async function drain(){
  if(sending) return;sending=true;
  try{while(queue.length){const b=queue[0];let response;try{response=await fetch(`${base}/api/v1/stations/${id}/samples`,{method:'POST',headers,body:JSON.stringify(b),signal:AbortSignal.timeout(5000)});}catch{break;}
    if(response.ok||response.status===409) queue.shift();else {console.warn(`Upload rejected: ${response.status}`);if(response.status>=400&&response.status<500) queue.shift();else break;}
  }}finally{sending=false;}
}
port.on('data',chunk=>{
  buffer+=chunk.toString();
  if(buffer.length>8192){buffer='';batcher.reset();console.warn('Oversized serial record discarded');return;}
  let at;while((at=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,at).trim();buffer=buffer.slice(at+1);try{const p=parseSerialSample(line);if(p){lastSample=Date.now();batcher.add(p);}else if(line)console.warn('Device: '+line.slice(0,160));}catch(error){batcher.reset();console.warn(error.message);}}
});
port.on('open',()=>{buffer='';batcher.reset();console.log(`Reading ${port.path}; 120 Hz gal, bounded upload queue`);});
port.on('close',()=>{batcher.reset();setTimeout(connect,2000);});
port.on('error',error=>console.warn(`Serial: ${error.message}`));
function connect(){if(!port.isOpen)port.open(error=>{if(error){console.warn(error.message);setTimeout(connect,3000);}});}
const retry=setInterval(()=>{
  void drain();
  if(port.isOpen&&!resetting&&Date.now()-lastBatch>15000){
    resetting=true;console.warn(`No complete batch for 15s (last sample ${Math.round((Date.now()-lastSample)/1000)}s ago); resetting ESP32 via EN`);
    batcher.reset();buffer='';port.set({dtr:false,rts:true},()=>setTimeout(()=>port.set({dtr:false,rts:false},()=>{lastBatch=Date.now();resetting=false;}),100));
  }
},2000);connect();
process.on('SIGINT',()=>{clearInterval(retry);if(port.isOpen)port.close(()=>process.exit(0));else process.exit(0);});
