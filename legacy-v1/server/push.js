import webpush from 'web-push';
import { requireValid } from '../shared/validation.js';
export function validateSubscription(s) {
  let url; try {url=new URL(s?.endpoint);} catch {requireValid(false,'invalid push endpoint');}
  requireValid(url.protocol==='https:' && !url.port && !url.username && !url.password && (url.hostname==='fcm.googleapis.com'||url.hostname==='updates.push.services.mozilla.com'||url.hostname==='web.push.apple.com'||url.hostname.endsWith('.notify.windows.com')), 'unsupported push provider');
  requireValid(s?.keys && ['p256dh','auth'].every(k=>typeof s.keys[k]==='string' && /^[A-Za-z0-9_-]{16,200}$/.test(s.keys[k])), 'invalid subscription keys');
  return {endpoint:url.href,keys:s.keys};
}
export function createPush(db, env, send=webpush.sendNotification.bind(webpush)) {
  const enabled=Boolean(env.VAPID_PUBLIC_KEY&&env.VAPID_PRIVATE_KEY&&env.VAPID_SUBJECT);
  if(enabled) webpush.setVapidDetails(env.VAPID_SUBJECT,env.VAPID_PUBLIC_KEY,env.VAPID_PRIVATE_KEY);
  const busy=new Set();
  return {enabled, async notify(station,summary) {
    if(!enabled||station.demo||!summary.ready||!summary.online||summary.clipped||summary.intensity===null||summary.intensity===undefined) return;
    const rows=db.prepare('SELECT * FROM subscriptions WHERE station_id=?').all(station.id);
    for(const row of rows) {
      if(summary.intensity<row.threshold) {if(row.above)db.prepare('UPDATE subscriptions SET above=0 WHERE id=?').run(row.id);continue;}
      if(row.above||Date.now()-row.last_sent<60000||busy.has(row.id)) continue;
      busy.add(row.id);
      try {
        await send(JSON.parse(row.body),JSON.stringify({title:`MK-NET 参考震度 ${summary.class}`,body:`${station.name}で設定震度に到達しました。民間観測の参考値です。`,url:`/?station=${station.id}`,tag:`mk-net-${station.id}`}),{TTL:30,timeout:5000});
        db.prepare('UPDATE subscriptions SET above=1,last_sent=? WHERE id=?').run(Date.now(),row.id);
      } catch(error) {
        if([404,410].includes(error.statusCode)) db.prepare('DELETE FROM subscriptions WHERE id=?').run(row.id);
        else console.warn(JSON.stringify({event:'push_failed',status:error.statusCode??'network'}));
      } finally {busy.delete(row.id);}
    }
  }};
}
