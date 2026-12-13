import {randomBytes,randomInt,randomUUID,createHmac} from 'node:crypto';
import {hash,equalSecret} from '../shared/security.js';
import {validateStation,requireValid} from '../shared/validation.js';
const SESSION='__Host-mk_session',WEEK=7*86400000;
const json=(body,status=200,headers={})=>Response.json(body,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...headers}});
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
const secret=()=>randomBytes(32).toString('base64url');
const cookie=(value,age=604800)=>`${SESSION}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}`;
const digest=(env,id,code)=>createHmac('sha256',env.ADMIN_TOKEN).update('login:'+id+':'+code).digest('hex');
const first=async stmt=>(await stmt.all()).results[0];
export async function accountUser(request,env){
  const raw=request.headers.get('cookie')?.split(';').map(s=>s.trim()).find(s=>s.startsWith(SESSION+'='))?.slice(SESSION.length+1);
  if(!raw||!/^[A-Za-z0-9_-]{43}$/.test(raw))return null;
  return await first(env.PUBLIC_REGISTRY_DB.prepare('SELECT u.id,u.email FROM user_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?').bind(hash(raw),Date.now()));
}
export async function accountApi(request,env,{readBody,sendCode,syncRegistry}={}){
  const url=new URL(request.url),path=url.pathname,method=request.method,db=env.PUBLIC_REGISTRY_DB,now=Date.now();
  if(!db)return json({error:'accounts unavailable'},503);
  try{
    if(!['GET','HEAD'].includes(method)){
      if(request.headers.get('origin')!==url.origin)return json({error:'same-origin request required'},403);
      if(request.headers.get('x-mk-request')!=='1')return json({error:'request header required'},403);
    }
    if(path==='/api/v1/auth/start'&&method==='POST'){
      const data=await readBody(request);requireValid(data.consent===true,'email login consent required');
      const email=typeof data.email==='string'?data.email.trim().toLowerCase():'';
      requireValid(email.length<=254&&/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,63}$/.test(email),'invalid email address');
      const ipHash=hash(env.ADMIN_TOKEN+':'+(request.headers.get('CF-Connecting-IP')||'unknown'));
      await db.batch([db.prepare('DELETE FROM login_challenges WHERE expires_at<?').bind(now-3600000),db.prepare('DELETE FROM user_sessions WHERE expires_at<?').bind(now)]);
      const rate=await first(db.prepare('SELECT COUNT(*) n,MAX(created_at) last FROM login_challenges WHERE email=? AND created_at>?').bind(email,now-900000));
      const ipRate=await first(db.prepare('SELECT COUNT(*) n FROM login_challenges WHERE ip_hash=? AND created_at>?').bind(ipHash,now-3600000));
      if(rate.n>=3||rate.last&&now-rate.last<60000||ipRate.n>=10)fail('login request rate limit',429);
      const id=randomUUID(),code=String(randomInt(100000000)).padStart(8,'0');
      try{await db.prepare('INSERT INTO login_challenges(id,email,code_hash,ip_hash,created_at,expires_at) VALUES(?,?,?,?,?,?)').bind(id,email,digest(env,id,code),ipHash,now,now+600000).run();}
      catch(e){if(/login_rate_limit/.test(e.message))fail('login request rate limit',429);throw e;}
      try{await sendCode(email,code);}catch{await db.prepare('DELETE FROM login_challenges WHERE id=?').bind(id).run();fail('email delivery unavailable',503);}
      return json({challengeId:id,expiresInSeconds:600},202);
    }
    if(path==='/api/v1/auth/verify'&&method==='POST'){
      const data=await readBody(request);requireValid(typeof data.challengeId==='string'&&/^[a-f0-9-]{36}$/.test(data.challengeId)&&/^\d{8}$/.test(data.code),'invalid or expired code');
      const row=await first(db.prepare('UPDATE login_challenges SET attempts=attempts+1 WHERE id=? AND expires_at>? AND attempts<5 AND consumed_at IS NULL RETURNING *').bind(data.challengeId,now));
      if(!row||!equalSecret(row.code_hash,digest(env,row.id,data.code)))fail('invalid or expired code',401);
      const consumed=await first(db.prepare('UPDATE login_challenges SET consumed_at=? WHERE id=? AND expires_at>? AND code_hash=? AND consumed_at IS NULL RETURNING email').bind(now,row.id,now,row.code_hash));
      if(!consumed)fail('invalid or expired code',401);
      await db.prepare('INSERT INTO users(id,email,verified_at,created_at) VALUES(?,?,?,?) ON CONFLICT(email) DO NOTHING').bind(randomUUID(),row.email,now,now).run();
      const user=await first(db.prepare('SELECT id,email FROM users WHERE email=?').bind(row.email));
      const token=secret();await db.prepare('INSERT INTO user_sessions VALUES(?,?,?,?)').bind(hash(token),user.id,now+WEEK,now).run();
      return json({user},200,{'Set-Cookie':cookie(token)});
    }
    const user=await accountUser(request,env);
    if(path==='/api/v1/auth/session'&&method==='GET')return json({user:user||null});
    if(!user)fail('user authentication required',401);
    if(path==='/api/v1/auth/session'&&method==='DELETE'){
      const raw=request.headers.get('cookie').split(';').map(s=>s.trim()).find(s=>s.startsWith(SESSION+'=')).slice(SESSION.length+1);
      await db.prepare('DELETE FROM user_sessions WHERE token_hash=?').bind(hash(raw)).run();return json({ok:true},200,{'Set-Cookie':cookie('',0)});
    }
    const view=row=>({station:JSON.parse(row.metadata),isPublic:row.is_public===1,updatedAt:row.updated_at});
    if(path==='/api/v1/account/stations'&&method==='GET'){
      const {results}=await db.prepare('SELECT metadata,is_public,updated_at FROM participant_stations WHERE owner_id=? AND deleted_at IS NULL ORDER BY created_at DESC').bind(user.id).all();
      return json({stations:results.map(view),maximumStations:20});
    }
    if(path==='/api/v1/account/stations'&&method==='POST'){
      const data=await readBody(request);requireValid(!Object.hasOwn(data,'id'),'station ID is generated by the server');
      const station=validateStation({...data,id:'pub-'+randomUUID()});requireValid(typeof station.sensor.rangeG==='number','rangeG required');
      const token=secret();
      await db.prepare('INSERT INTO participant_stations(id,metadata,token_hash,registered_by_hash,registered_day,created_at,owner_id,is_public,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').bind(station.id,JSON.stringify(station),hash(token),hash(user.id),new Date(now).toISOString().slice(0,10),now,user.id,0,now).run();
      const synced=await syncRegistry();return json({station,isPublic:false,token,synced},201);
    }
    const match=path.match(/^\/api\/v1\/account\/stations\/([a-z0-9-]{3,40})(\/key)?$/);
    if(match){
      const [,id,key]=match,row=await first(db.prepare('SELECT * FROM participant_stations WHERE id=? AND owner_id=? AND deleted_at IS NULL').bind(id,user.id));
      if(!row)fail('station not found',404);
      if(key&&method==='POST'){const token=secret();await db.prepare('UPDATE participant_stations SET token_hash=?,updated_at=? WHERE id=? AND owner_id=? AND deleted_at IS NULL').bind(hash(token),now,id,user.id).run();return json({token,synced:await syncRegistry()});}
      if(!key&&method==='PUT'){
        const data=await readBody(request);requireValid(typeof data.isPublic==='boolean','isPublic required');requireValid(!data.isPublic||data.consent===true,'public metadata consent required');
        const station=validateStation({...data,id});requireValid(typeof station.sensor.rangeG==='number','rangeG required');
        await db.prepare('UPDATE participant_stations SET metadata=?,is_public=?,updated_at=? WHERE id=? AND owner_id=? AND deleted_at IS NULL').bind(JSON.stringify(station),data.isPublic?1:0,now,id,user.id).run();
        return json({station,isPublic:data.isPublic,synced:await syncRegistry()});
      }
      if(!key&&method==='DELETE'){
        await db.prepare('UPDATE participant_stations SET deleted_at=?,is_public=0,token_hash=?,metadata=?,updated_at=? WHERE id=? AND owner_id=? AND deleted_at IS NULL').bind(now,hash(secret()),JSON.stringify({id,name:'deleted'}),now,id,user.id).run();
        return json({ok:true,synced:await syncRegistry()});
      }
    }
    return json({error:'not found'},404);
  }catch(e){if(/(?:account_station_capacity|public_registry_capacity)/.test(e.message))return json({error:'station capacity reached'},409);return json({error:e.status?e.message:'account service unavailable'},e.status||503);}
}
