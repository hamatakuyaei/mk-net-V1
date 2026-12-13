import { DurableObject } from 'cloudflare:workers';
import { cloudStore } from './cloud-store.js';
import { ObservationService,storageQuotaError } from './observation-service.js';
import {memoryRegistry} from './memory-registry.js';
import {PublicRegistry} from './public-registry.js';
export class ObservationNetwork extends DurableObject{
  constructor(ctx,env){
    super(ctx,env);
    if(env.SELF_HOSTED==='true'){
      ctx.blockConcurrencyWhile(async()=>{await ctx.storage.deleteAlarm();for(const ws of ctx.getWebSockets())ws.close(1012,'moved to self-hosted server');});
      return;
    }
    this.options={broadcast:(m,id)=>this.broadcast(m,id),waitUntil:p=>ctx.waitUntil(p),publicRegistry:new PublicRegistry(env.PUBLIC_REGISTRY_DB,env.ADMIN_TOKEN)};
    try{this.service=new ObservationService(cloudStore(ctx.storage),env,this.options);}
    catch(error){if(!storageQuotaError(error))throw error;this.service=new ObservationService(memoryRegistry(env.STATION_REGISTRY_SNAPSHOT),env,{...this.options,readOnly:true});this.registryFallback=true;}
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping','pong'));
    this.nextAlarmCheck=0;
    ctx.blockConcurrencyWhile(()=>this.ensureAlarm());
  }
  async ensureAlarm(force=false){
    this.nextAlarmCheck=Date.now()+60000;
    try{
      if(force||await this.ctx.storage.getAlarm()===null)await this.ctx.storage.setAlarm(Date.now()+60000);
      if(this.registryFallback){
        const recovered=new ObservationService(cloudStore(this.ctx.storage),this.env,this.options);
        recovered.engine=this.service.engine;recovered.live=this.service.live;recovered.cursors=this.service.cursors;
        for(const cursor of recovered.cursors.values())cursor.reservedUntil=0;
        this.service=recovered;this.registryFallback=false;
      }
      this.service.resumeStorage();
    }
    catch(error){if(!storageQuotaError(error))throw error;this.service.storageReadOnly=true;}
  }
  async fetch(request){
    if(this.env.SELF_HOSTED==='true')return new Response('Moved to self-hosted server',{status:410});
    if(Date.now()>=this.nextAlarmCheck)this.ctx.waitUntil(this.ensureAlarm());
    const url=new URL(request.url);
    if(url.pathname==='/ws'){
      try{await this.service.publicRegistry.refresh();}catch{/* Preserve existing observations during D1 outages. */}
      if(request.headers.get('Upgrade')?.toLowerCase()!=='websocket')return new Response('WebSocket required',{status:426});
      if(this.ctx.getWebSockets().length>=500)return new Response('Capacity reached',{status:503});
      const [client,server]=Object.values(new WebSocketPair());this.ctx.acceptWebSocket(server);
      server.serializeAttachment({station:url.searchParams.get('station')});server.send(JSON.stringify({type:'stations',stations:this.service.list()}));
      return new Response(null,{status:101,webSocket:client});
    }
    return this.service.fetch(request);
  }
  broadcast(message,id){const data=JSON.stringify(message);for(const ws of this.ctx.getWebSockets()){
    const station=ws.deserializeAttachment()?.station;if(id&&station&&station!==id)continue;
    try{ws.send(data);}catch{ws.close(1013,'slow consumer');}
  }}
  webSocketMessage(ws){ws.close(1008,'read only');}
  webSocketClose(ws){ws.close();}
  webSocketError(ws){ws.close(1011,'connection error');}
  async alarm(){if(this.env.SELF_HOSTED==='true'){await this.ctx.storage.deleteAlarm();return;}this.service.clean();this.broadcast({type:'stations',stations:this.service.list()});await this.ensureAlarm(true);}
}
