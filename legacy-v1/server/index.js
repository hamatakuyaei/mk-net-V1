import express from 'express';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {existsSync,readFileSync} from 'node:fs';
import {parse} from 'dotenv';
import {WebSocketServer,WebSocket} from 'ws';
import {openStore,equalSecret} from './store.js';
import {ObservationService} from '../worker/observation-service.js';
import {RemoteRegistry} from './registry.js';
import {withApiCors,apiPreflight} from '../shared/api-cors.js';
import {MknetV2Ingest,MKNET_MAX_FRAME_SIZE} from './mknet-v2.js';

// HTTP, WebSocket, filtering and push run in Node.js. No Cloudflare runtime required.
export function createApp(env=process.env){
  if(!env.ADMIN_TOKEN||env.ADMIN_TOKEN.length<32)throw Error('ADMIN_TOKEN (32+ characters) required');
  const db=openStore(env.DATA_DIR||'data/selfhost');
  const allowed=new Set((env.ALLOWED_ORIGINS||'').split(',').filter(Boolean));
  const direct=env.DIRECT_PUBLIC==='true';
  const app=express(),server=createServer(app),wss=new WebSocketServer({noServer:true,maxPayload:1024});
  // Keep-Alive > Cloudflare Tunnel idle timeout (90s) to prevent periodic 502 races.
  server.keepAliveTimeout=95000;
  server.headersTimeout=96000;
  const wssMknet=new WebSocketServer({noServer:true,maxPayload:4096});
  const pending=new Set();
  const broadcast=(message,id)=>{const body=JSON.stringify(message);for(const ws of wss.clients){
    if(ws.readyState!==WebSocket.OPEN||(id&&ws.stationId&&id!==ws.stationId))continue;
    if(ws.bufferedAmount>512*1024)ws.close(1013,'slow consumer');else ws.send(body);
  }};
  const registry=env.REGISTRY_URL?new RemoteRegistry(env,db):undefined;
  const service=new ObservationService(db,{...env,SELF_HOSTED:'true'}, {publicRegistry:registry,broadcast,waitUntil:p=>{pending.add(p);p.finally(()=>pending.delete(p));}});
  const mknetV2=new MknetV2Ingest(service,env);
  if(registry)registry.onChange=(before,after)=>{
    for(const [id,old] of before){const row=after.get(id);if(!row||row.is_public===0||old.is_public!==row.is_public||old.metadata!==row.metadata){service.live.delete(id);service.engine.states.delete(id);}}
    broadcast({type:'stations',stations:service.list()});
  };
  let queue=Promise.resolve();
  const originAllowed=req=>!req.headers.origin||allowed.has(req.headers.origin)||req.headers.origin===env.REALTIME_BASE_URL;
  const authorized=req=>direct||!env.ORIGIN_SECRET||equalSecret(req.headers['x-mk-origin-secret'],env.ORIGIN_SECRET);
  app.disable('x-powered-by');
  app.use(express.raw({type:()=>true,limit:'128kb'}));
  app.use(async(req,res)=>{
    try{
      if(!authorized(req))return res.status(403).json({error:'origin authentication required'});
      if(req.path==='/v1/bootstrap'&&req.method==='GET'){
        res.setHeader('Cache-Control','no-store');
        res.setHeader('Content-Type','text/plain; charset=utf-8');
        return res.status(200).send(mknetV2.healthyIngestUrls(0).join('\n')+'\n');
      }
      if(req.path==='/v1/mknet/health'&&req.method==='GET'){
        res.setHeader('Cache-Control','no-store');
        return res.status(200).json({ok:true,protocol:'mknet-v2',clusterUrls:mknetV2.healthyIngestUrls(0),stats:mknetV2.stats});
      }
      if(req.path.startsWith('/internal/')){
        res.setHeader('Cache-Control','no-store');
        if(!env.ORIGIN_SECRET||!equalSecret(req.headers.authorization,'Bearer '+env.ORIGIN_SECRET))return res.status(401).json({error:'authentication required'});
        if(req.path==='/internal/registry-sync'&&req.method==='POST'&&registry){
          const task=queue.then(async()=>{
            if(registry.loading)await registry.loading.catch(()=>{});const before=registry.rows;registry.nextRefresh=0;await registry.refresh();
            for(const id of service.live.keys()){const row=service.stationRow(id),old=before.get(id);if(!row||row.is_public===0||old&&((old.is_public??1)!==(row.is_public??1)||old.metadata!==row.metadata)){service.live.delete(id);service.engine.states.delete(id);}}
            broadcast({type:'stations',stations:service.list()});
          });queue=task.catch(()=>{});await task;return res.json({ok:true});
        }
        return res.status(404).json({error:'not found'});
      }
      if(!['GET','HEAD','OPTIONS'].includes(req.method)&&!originAllowed(req))return res.status(403).json({error:'cross-origin request denied'});
      if(req.path==='/api/v1/stations/register'&&req.method==='POST'&&env.REGISTRY_URL)return res.redirect(307,new URL('/api/v1/stations/register',env.REGISTRY_URL).href);
      const headers=new Headers();
      for(const name of ['authorization','content-type','origin'])if(req.headers[name])headers.set(name,req.headers[name]);
      // Trust the edge IP only when the sole caller is the local tunnel connector.
      headers.set('CF-Connecting-IP',env.TRUST_TUNNEL==='true'&&['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)?String(req.headers['cf-connecting-ip']||req.socket.remoteAddress):req.socket.remoteAddress||'unknown');
      const request=new Request(new URL(req.originalUrl,env.REALTIME_BASE_URL||'http://localhost'),{method:req.method,headers,...(!['GET','HEAD'].includes(req.method)&&req.body?.length?{body:req.body}:{})});
      const preflight=apiPreflight(request);
      const task=preflight?Promise.resolve(preflight):queue.then(()=>service.fetch(request));
      queue=task.catch(()=>{});
      const response=withApiCors(await task);
      res.status(response.status);response.headers.forEach((v,k)=>res.setHeader(k,v));res.end(Buffer.from(await response.arrayBuffer()));
    }catch(error){res.status(error.status||500).json({error:error.status?error.message:'internal error'});}
  });
  app.use((error,_req,res,_next)=>res.status(error.status||500).json({error:error.status===413?'payload too large':'invalid request'}));
  const rejectUpgrade=(socket,status,message)=>{socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);socket.destroy();};
  server.on('upgrade',(req,socket,head)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/ws'){
      if(!authorized(req)||!originAllowed(req)||wss.clients.size>=500){socket.destroy();return;}
      wss.handleUpgrade(req,socket,head,ws=>{
        ws.stationId=url.searchParams.get('station');ws.alive=true;
        ws.on('pong',()=>{ws.alive=true;});ws.on('error',()=>{});
        ws.on('message',data=>{if(data.toString()==='ping')ws.send('pong');else ws.close(1008,'read only');});
        ws.send(JSON.stringify({type:'stations',stations:service.list()}));
      });
      return;
    }
    if(url.pathname==='/v1/mknet'||url.pathname==='/v1/stream'||url.pathname==='/v1/subscribe'){
      if(!authorized(req)||wssMknet.clients.size>=500){rejectUpgrade(socket,403,'Forbidden');return;}
      const role=(req.headers['x-mknet-role']||url.searchParams.get('role')||(url.pathname==='/v1/subscribe'?'subscriber':'station')).toLowerCase().trim();
      if(role==='subscriber'||role==='sub'){
        if(!mknetV2.authorizeSubscriber(req)){rejectUpgrade(socket,401,'Unauthorized');return;}
        wssMknet.handleUpgrade(req,socket,head,ws=>{
          ws.alive=true;ws.missedPongs=0;
          ws.on('pong',()=>{ws.alive=true;ws.missedPongs=0;});ws.on('error',()=>{});
          mknetV2.attachSubscriber(ws);
        });
        return;
      }
      const authInfo=mknetV2.authorizeStation(req,url);
      if(!authInfo.ok){rejectUpgrade(socket,authInfo.status,authInfo.status===409?'Conflict':'Unauthorized');return;}
      wssMknet.handleUpgrade(req,socket,head,ws=>{
        ws.alive=true;ws.missedPongs=0;
        ws.on('pong',()=>{ws.alive=true;ws.missedPongs=0;});
        ws.on('message',()=>{ws.alive=true;ws.missedPongs=0;});
        ws.on('error',()=>{});
        mknetV2.attachStation(ws,authInfo);
      });
      return;
    }
    socket.destroy();
  });
  const heartbeat=setInterval(()=>{
    for(const ws of wss.clients){if(!ws.alive){ws.terminate();continue;}ws.alive=false;ws.ping();}
    for(const ws of wssMknet.clients){
      if(!ws.alive&&++ws.missedPongs>=3){ws.terminate();continue;}
      ws.alive=false;ws.ping();
    }
    broadcast({type:'stations',stations:service.list()});
  },5000);heartbeat.unref();
  const cleanup=setInterval(()=>{service.clean();void service.publicRegistry.refresh().catch(()=>{});},60000);cleanup.unref();
  const ready=service.publicRegistry.refresh().catch(()=>console.warn('Registry unavailable; using cached station metadata'));
  return {app,server,db,service,engine:service.engine,mknetV2,ready,close:async()=>{
    clearInterval(heartbeat);clearInterval(cleanup);
    for(const ws of wss.clients)ws.terminate();wss.close();
    for(const ws of wssMknet.clients)ws.terminate();wssMknet.close();
    await new Promise(r=>server.close(r));await queue;await Promise.allSettled([...pending]);db.close();
  }};
}
if(process.argv[1]&&resolve(process.argv[1])===resolve('server/index.js')){
  // Read private settings again on process restart, including under the supervisor.
  const runtimeEnv={...process.env,...(existsSync('.env')?parse(readFileSync('.env','utf8')):{})};
  const instance=createApp(runtimeEnv);await instance.ready;
  instance.server.listen(Number(runtimeEnv.PORT||3000),runtimeEnv.HOST||'127.0.0.1',()=>console.log('MK-NET Node.js listening on '+(runtimeEnv.HOST||'127.0.0.1')+':'+(runtimeEnv.PORT||3000)));
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>instance.close().then(()=>process.exit(0)));
}
