import {WebSocket} from 'ws';
let socket,count=0,lastAt=Date.now(),ready=false,stopping=false,reconnects=0;
const started=Date.now(),sequences=new Set();
const monitor=setInterval(()=>{if(Date.now()-lastAt>10000){console.error('No real samples for 10s');process.exitCode=1;}},5000);
function connect(){
  if(stopping)return;socket=new WebSocket('wss://mk-net2.nittc.jp/ws?station=mk-001');
  socket.on('open',async()=>{try{const r=await fetch('https://mk-net2.nittc.jp/api/v1/stations/mk-001/waveform?seconds=15');const j=await r.json();for(const b of j.batches||[])if(b.startedAt>=started)sequences.add(b.sequence);}catch{}});
  socket.on('message',data=>{const m=JSON.parse(data);if(m.type!=='samples')return;count++;lastAt=Date.now();ready=m.status.ready;sequences.add(m.batch.sequence);if(count%15===0)console.log(`${count} live batches, reconnects=${reconnects}, ready=${ready}`);});
  socket.on('error',()=>{});socket.on('close',()=>{if(!stopping){reconnects++;setTimeout(connect,1500);}});
}
connect();
setTimeout(()=>{stopping=true;clearInterval(monitor);socket.terminate();const sorted=[...sequences].sort((a,b)=>a-b);const missing=sorted.length?sorted.at(-1)-sorted[0]+1-sorted.length:0;console.log(JSON.stringify({liveBatches:count,totalBatches:sequences.size,missing,reconnects,ready}));if(sequences.size<55||missing||!ready)process.exitCode=1;},65000);
