import {validateStation} from '../shared/validation.js';
export class RemoteRegistry{
  constructor(env,db){this.env=env;this.db=db;this.rows=new Map(db.prepare('SELECT * FROM registry_cache').all().map(r=>[r.id,r]));this.nextRefresh=0;}
  async refresh(){
    if(this.loading)return this.loading;
    if(Date.now()<this.nextRefresh)return;
    this.nextRefresh=Date.now()+600000;
    this.loading=this.load().catch(e=>{this.nextRefresh=Date.now()+60000;throw e;}).finally(()=>{this.loading=null;});
    return this.loading;
  }
  async load(){
    const url=new URL('/internal/registry',this.env.REGISTRY_URL);
    if(url.protocol!=='https:'&&url.hostname!=='127.0.0.1')throw Error('Registry requires HTTPS');
    const r=await fetch(url,{headers:{Authorization:'Bearer '+this.env.ORIGIN_SECRET},redirect:'error',signal:AbortSignal.timeout(10000)});
    if(!r.ok)throw Error('Registry unavailable: '+r.status);
    const {rows}=await r.json();if(!Array.isArray(rows)||rows.length>300)throw Error('Invalid registry');
    const entries=rows.map(row=>{const s=validateStation(JSON.parse(row.metadata));if(!/^[a-f0-9]{64}$/.test(row.token_hash))throw Error('Invalid key hash');return {id:s.id,metadata:JSON.stringify(s),token_hash:row.token_hash,is_public:row.is_public===0?0:1,owner_id:row.owner_id||null,updated_at:row.updated_at||0};});
    this.db.transaction(()=>{this.db.exec('DELETE FROM registry_cache');for(const row of entries)this.db.prepare('INSERT INTO registry_cache(id,metadata,token_hash,is_public,owner_id,updated_at) VALUES(?,?,?,?,?,?)').run(row.id,row.metadata,row.token_hash,row.is_public,row.owner_id,row.updated_at);});
    const before=this.rows;this.rows=new Map(entries.map(row=>[row.id,row]));this.onChange?.(before,this.rows);
  }
  async register(data){
    const r=await fetch(new URL('/api/v1/stations/register',this.env.REGISTRY_URL),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),redirect:'error',signal:AbortSignal.timeout(10000)});
    const result=await r.json();if(!r.ok)throw Object.assign(Error(result.error),{status:r.status});
    this.nextRefresh=0;await this.refresh();return result;
  }
}
