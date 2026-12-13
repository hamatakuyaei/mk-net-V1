import { DurableObject } from 'cloudflare:workers';
import { timingSafeEqual, createHash } from 'node:crypto';
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&timingSafeEqual(createHash('sha256').update(a).digest(),createHash('sha256').update(b).digest());
const unavailable=()=>Response.json({error:'observation server offline'},{status:503,headers:{'Cache-Control':'no-store'}});

// One coordination object per PC gateway. Measurements remain on the Node.js PC.
export class PcRelay extends DurableObject {
  constructor(ctx,env){super(ctx,env);this.pending=new Map();if(env.SELF_HOSTED==='true')for(const ws of ctx.getWebSockets())ws.close(1012,'moved to Tunnel');}
  async fetch(request){
    if(this.env.SELF_HOSTED==='true')return new Response('Moved to Tunnel',{status:410});
    const url=new URL(request.url),isAgent=url.pathname==='/relay/connect';
    if(isAgent){
      if(!this.env.ORIGIN_SECRET||!same(request.headers.get('authorization'),`Bearer ${this.env.ORIGIN_SECRET}`))return new Response('Unauthorized',{status:401});
      if(request.headers.get('Upgrade')?.toLowerCase()!=='websocket')return new Response('WebSocket required',{status:426});
      for(const old of this.ctx.getWebSockets('agent'))old.close(1012,'replaced');
      const [client,server]=Object.values(new WebSocketPair());this.ctx.acceptWebSocket(server,['agent']);server.serializeAttachment({agent:true});
      return new Response(null,{status:101,webSocket:client});
    }
    const agent=this.ctx.getWebSockets('agent').find(ws=>ws.readyState===1);
    if(!agent)return unavailable();
    if(url.pathname==='/ws'){
      if(request.headers.get('Upgrade')?.toLowerCase()!=='websocket')return new Response('WebSocket required',{status:426});
      if(this.ctx.getWebSockets('browser').length>=500)return new Response('Capacity reached',{status:503});
      const [client,server]=Object.values(new WebSocketPair());this.ctx.acceptWebSocket(server,['browser']);server.serializeAttachment({station:url.searchParams.get('station')});
      return new Response(null,{status:101,webSocket:client});
    }
    if(this.pending.size>=100)return new Response('Busy',{status:503});
    const chunks=[];let length=0;
    if(request.body){const reader=request.body.getReader();while(true){const {value,done}=await reader.read();if(done)break;length+=value.length;if(length>131072){await reader.cancel();return new Response('Payload too large',{status:413});}chunks.push(value);}}
    const body=new Uint8Array(length);let offset=0;for(const c of chunks){body.set(c,offset);offset+=c.length;}
    const id=crypto.randomUUID();
    const response=new Promise(resolve=>{
      const timeout=setTimeout(()=>{this.pending.delete(id);resolve(unavailable());},10000);
      this.pending.set(id,{resolve,timeout});
    });
    agent.send(JSON.stringify({type:'request',id,method:request.method,path:url.pathname+url.search,headers:{authorization:request.headers.get('authorization')||'','content-type':request.headers.get('content-type')||'application/json','x-mk-client-ip':request.headers.get('CF-Connecting-IP')||'unknown'},body:Buffer.from(body).toString('base64')}));
    return response;
  }
  webSocketMessage(ws,message){
    if(!ws.deserializeAttachment()?.agent){ws.close(1008,'read only');return;}
    if(typeof message!=='string'||message.length>6000000){ws.close(1009,'message too large');return;}
    let m;try{m=JSON.parse(message);}catch{return;}
    if(m.type==='response'){
      const p=this.pending.get(m.id);if(!p)return;clearTimeout(p.timeout);this.pending.delete(m.id);
      const status=Number(m.status);if(status<200||status>599){p.resolve(unavailable());return;}
      p.resolve(new Response([204,205,304].includes(status)?null:Buffer.from(m.body||'','base64'),{status,headers:{'Content-Type':m.contentType||'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}}));
    }
    if(m.type==='event'&&['samples','stations'].includes(m.message?.type)){
      const data=JSON.stringify(m.message);
      for(const client of this.ctx.getWebSockets('browser')){
        const station=client.deserializeAttachment()?.station;
        if(m.message.type==='samples'&&station&&station!==m.message.stationId)continue;
        try{client.send(data);}catch{client.close(1013,'slow consumer');}
      }
    }
  }
  webSocketClose(ws,code,reason){
    if(ws.deserializeAttachment()?.agent){for(const client of this.ctx.getWebSockets('browser'))client.close(1012,'observation server disconnected');for(const p of this.pending.values()){clearTimeout(p.timeout);p.resolve(unavailable());}this.pending.clear();}
    ws.close();
  }
  webSocketError(ws){ws.close(1011,'connection error');}
}
