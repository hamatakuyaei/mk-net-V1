// Isolated browser QA: in-memory test D1, loopback only, no SMTP or production credentials.
import express from 'express';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {accountApi} from '../worker/accounts.js';
import {readBody} from '../worker/registry-api.js';
import {hash} from '../shared/security.js';
const sql=new DatabaseSync(':memory:');
const loginPreview=process.argv.includes('--login');
for(const file of ['0001_public_registry.sql','0002_accounts.sql'])sql.exec(readFileSync('worker/migrations/'+file,'utf8'));
const db={prepare(q){let args=[];return {bind(...a){args=a;return this;},async all(){return {results:sql.prepare(q).all(...args)};},async run(){return {meta:{changes:sql.prepare(q).run(...args).changes}};}};},async batch(rows){sql.exec('BEGIN');try{const results=[];for(const row of rows)results.push(await row.run());sql.exec('COMMIT');return results;}catch(e){sql.exec('ROLLBACK');throw e;}}};
const token=randomBytes(32).toString('base64url'),now=Date.now();
sql.prepare('INSERT INTO users VALUES(?,?,?,?)').run('preview-user','preview@example.test',now,now);
sql.prepare('INSERT INTO user_sessions VALUES(?,?,?,?)').run(hash(token),'preview-user',now+3600000,now);
const app=express();app.use(express.raw({type:()=>true,limit:'128kb'}));
app.use(async(req,res,next)=>{
  if(!req.path.startsWith('/api/v1/'))return next();
  const headers=new Headers();for(const name of ['content-type','origin','x-mk-request'])if(req.headers[name])headers.set(name,req.headers[name]);
  if(!loginPreview)headers.set('Cookie','__Host-mk_session='+token);
  const request=new Request('http://'+req.headers.host+req.originalUrl,{method:req.method,headers,...(!['GET','HEAD'].includes(req.method)&&req.body?.length?{body:req.body}:{})});
  const response=await accountApi(request,{ADMIN_TOKEN:'preview-only-admin-secret-never-production',PUBLIC_REGISTRY_DB:db},{readBody,sendCode:async()=>{if(!loginPreview)throw Error('No SMTP in preview');},syncRegistry:async()=>true});
  res.status(response.status);response.headers.forEach((v,k)=>res.setHeader(k,v));res.end(Buffer.from(await response.arrayBuffer()));
});
app.use(express.static('dist'));
const server=app.listen(0,'127.0.0.1',()=>console.log('Isolated account preview: http://127.0.0.1:'+server.address().port+(loginPreview?'/participate/':'/account/')));
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>server.close(()=>{sql.close();process.exit(0);}));
