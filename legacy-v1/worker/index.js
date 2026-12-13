export {PcRelay,ObservationNetwork} from './retired-objects.js';
import {apiPreflight,withApiCors} from '../shared/api-cors.js';
import {registryApi} from './registry-api.js';
async function handle(request,env){
  const url=new URL(request.url);
  if(url.pathname==='/internal/registry'||url.pathname==='/api/v1/stations/register'||url.pathname==='/api/v1/config'||url.pathname.startsWith('/api/v1/auth/')||url.pathname.startsWith('/api/v1/account/')){
    const response=await registryApi(request,env);if(response)return response;
  }
  if(url.pathname.startsWith('/api/')||url.pathname==='/ws'){
    const target=new URL(env.REALTIME_BASE_URL);target.pathname=url.pathname;target.search=url.search;
    if(target.protocol!=='https:'||target.origin===url.origin)return Response.json({error:'invalid realtime server'},{status:503});
    return new Response(null,{status:307,headers:{Location:target.href,'Cache-Control':'no-store'}});
  }
  if(url.pathname.startsWith('/relay/')||url.pathname.startsWith('/internal/'))return new Response('Gone',{status:410});
  return env.ASSETS.fetch(request);
}
export default {async fetch(request,env){
  const preflight=apiPreflight(request);if(preflight)return preflight;
  const response=await handle(request,env);
  const path=new URL(request.url).pathname;
  return path.startsWith('/api/v1/')&&!path.startsWith('/api/v1/auth/')&&!path.startsWith('/api/v1/account/')?withApiCors(response):response;
}};
