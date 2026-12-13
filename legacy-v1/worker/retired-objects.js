import {DurableObject} from 'cloudflare:workers';
// Retain old namespaces for recovery, but stop their alarms and connections.
class RetiredObject extends DurableObject{
  constructor(ctx,env){super(ctx,env);ctx.blockConcurrencyWhile(async()=>{
    await ctx.storage.deleteAlarm();for(const ws of ctx.getWebSockets())ws.close(1012,'moved to self-hosted Node.js');
  });}
  fetch(){return new Response('Moved to self-hosted Node.js',{status:410});}
  async alarm(){await this.ctx.storage.deleteAlarm();}
  webSocketMessage(ws){ws.close(1012,'moved to self-hosted Node.js');}
  webSocketClose(ws){ws.close();}
  webSocketError(ws){ws.close();}
}
export class PcRelay extends RetiredObject{}
export class ObservationNetwork extends RetiredObject{}
