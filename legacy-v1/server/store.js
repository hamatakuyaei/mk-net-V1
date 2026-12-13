import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
export {hash,equalSecret} from '../shared/security.js';
export function openStore(directory='data') {
  mkdirSync(directory,{recursive:true});
  const db = new DatabaseSync(resolve(directory,'mk-net.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS stations(id TEXT PRIMARY KEY, metadata TEXT NOT NULL, token_hash TEXT NOT NULL,status TEXT);
    CREATE TABLE IF NOT EXISTS batches(station_id TEXT, sequence INTEGER, started_at REAL, received_at REAL, body TEXT, PRIMARY KEY(station_id,sequence));
    CREATE INDEX IF NOT EXISTS batch_time ON batches(received_at);
    CREATE TABLE IF NOT EXISTS subscriptions(id TEXT PRIMARY KEY, token_hash TEXT, station_id TEXT, threshold REAL, body TEXT, last_sent REAL DEFAULT 0, above INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS registry_cache(id TEXT PRIMARY KEY,metadata TEXT NOT NULL,token_hash TEXT NOT NULL,is_public INTEGER NOT NULL DEFAULT 1,owner_id TEXT,updated_at INTEGER DEFAULT 0);
  `);
  if(!db.prepare('PRAGMA table_info(stations)').all().some(c=>c.name==='status'))db.exec('ALTER TABLE stations ADD COLUMN status TEXT');
  for(const [name,type] of [['is_public','INTEGER NOT NULL DEFAULT 1'],['owner_id','TEXT'],['updated_at','INTEGER DEFAULT 0']])if(!db.prepare('PRAGMA table_info(registry_cache)').all().some(c=>c.name===name))db.exec(`ALTER TABLE registry_cache ADD COLUMN ${name} ${type}`);
  db.transaction=fn=>{db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
  return db;
}
