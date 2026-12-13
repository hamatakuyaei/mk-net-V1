// Build replaces these placeholders with the complete, versioned application shell.
const CACHE='mk-net-shell-__BUILD_ID__';
const SHELL=__PRECACHE_MANIFEST__;
self.addEventListener('install',event=>{
  event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(SHELL)).then(()=>self.skipWaiting()));
});
self.addEventListener('activate',event=>event.waitUntil(
  caches.keys().then(keys=>Promise.all(keys.filter(key=>key.startsWith('mk-net-shell-')&&key!==CACHE).map(key=>caches.delete(key)))).then(()=>self.clients.claim())
));
self.addEventListener('fetch',event=>{
  const request=event.request,url=new URL(request.url);
  if(request.method!=='GET'||url.origin!==location.origin)return;
  // Never intercept account, telemetry, API or WebSocket requests.
  if(url.pathname.startsWith('/v1/')||url.pathname==='/healthz'||url.pathname==='/metrics'||url.pathname.startsWith('/api/')||url.pathname.startsWith('/internal/')||url.pathname.startsWith('/relay/')||url.pathname==='/ws')return;
  if(request.mode==='navigate'){
    event.respondWith(fetch(request).catch(async()=>{
      const cache=await caches.open(CACHE);
      return await cache.match(url.pathname==='/'?'/':'/offline.html')||Response.error();
    }));
  }else if(SHELL.includes(url.pathname)){
    event.respondWith(caches.open(CACHE).then(async cache=>await cache.match(url.pathname)||fetch(request)));
  }
});
self.addEventListener('push',event=>{let data;try{data=event.data.json();}catch{return;}event.waitUntil(self.registration.showNotification(data.title||'MK-NET',{body:data.body,tag:data.tag,icon:'/icon-192.png',data:{url:data.url||'/'},timestamp:Date.now()}));});
self.addEventListener('notificationclick',event=>{event.notification.close();const url=new URL(event.notification.data?.url||'/',self.location.origin);if(url.origin!==self.location.origin)return;event.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(async windows=>{for(const w of windows){await w.navigate(url.href);await w.focus();return;}await self.clients.openWindow(url.href);}));});
