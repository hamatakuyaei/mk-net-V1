import {WebSocket} from 'ws';
const base=process.env.API_BASE||'http://127.0.0.1:3000';
const originSecret=process.env.ORIGIN_SECRET;if(!originSecret)throw Error('ORIGIN_SECRET required');
const remote=process.env.RELAY_URL||'wss://mk-net2.nittc.jp/relay/connect';
if(!remote.startsWith('wss://'))throw Error('TLS required');
let outbound,local,stopping=false,inFlight=0;
function connect(){
  if(stopping)return;
  outbound=new WebSocket(remote,{headers:{Authorization:`Bearer ${originSecret}`},maxPayload:200000,handshakeTimeout:10000});
  outbound.on('open',()=>{console.log('PC relay connected over WSS 443');connectLocal();});
  outbound.on('message',data=>{void handleRequest(data).catch(()=>console.warn('Relay request failed'));});
  outbound.on('close',()=>{local?.close();console.warn('PC relay disconnected; reconnecting');setTimeout(connect,3000);});
  outbound.on('error',error=>console.warn('PC relay:',error.message));
}
function connectLocal(){
  if(stopping||outbound.readyState!==WebSocket.OPEN)return;
  local=new WebSocket(base.replace(/^http/,'ws')+'/ws',{headers:{'X-MK-Origin-Secret':originSecret}});
  local.on('message',data=>{if(outbound.readyState===WebSocket.OPEN){if(outbound.bufferedAmount>2000000){outbound.close(1013,'backpressure');return;}outbound.send(JSON.stringify({type:'event',message:JSON.parse(data)}));}});
  local.on('error',()=>{});local.on('close',()=>{if(outbound.readyState===WebSocket.OPEN)setTimeout(connectLocal,2000);});
}
async function handleRequest(data){
  const m=JSON.parse(data);if(m.type!=='request')return;
  if(inFlight>=100)return;
  if(typeof m.path!=='string'||!m.path.startsWith('/api/v1/')||m.path.includes('://'))return;
  inFlight++;
  let reply;
  try{
    const url=new URL(m.path,base);if(url.origin!==new URL(base).origin)throw Error('invalid origin');
    const response=await fetch(url,{method:m.method,headers:{...m.headers,'X-MK-Origin-Secret':originSecret},body:['GET','HEAD'].includes(m.method)?undefined:Buffer.from(m.body,'base64'),redirect:'manual',signal:AbortSignal.timeout(8000)});
    const body=await response.arrayBuffer();if(body.byteLength>4000000)throw Error('response too large');
    reply={type:'response',id:m.id,status:response.status,contentType:response.headers.get('content-type'),body:Buffer.from(body).toString('base64')};
  }catch{reply={type:'response',id:m.id,status:503,body:Buffer.from(JSON.stringify({error:'observation server unavailable'})).toString('base64')};}
  finally{inFlight--;}
  if(outbound.readyState===WebSocket.OPEN)outbound.send(JSON.stringify(reply));
}
const ping=setInterval(()=>{if(outbound?.readyState===WebSocket.OPEN)outbound.ping();},25000);connect();
process.on('SIGINT',()=>{stopping=true;clearInterval(ping);local?.close();outbound?.close();setTimeout(()=>process.exit(0),300);});
