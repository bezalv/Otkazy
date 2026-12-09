import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {sanitizePrejudgeArtifact} from '../core/persistence/prejudge.mjs';

export function clean(value){
 const scrubbed=JSON.parse(JSON.stringify(value,(key,v)=>{
  if(/^(authorization|api_key|apiKey|access_token|refresh_token|password|secret|_esd)$/i.test(key))return '[скрыто]';
  if(typeof v==='string')return v.replace(/https?:\/\/[^\s"'<>]+/g,text=>{try{const url=new URL(text);if(url.searchParams.has('_esd')){url.searchParams.set('_esd','[скрыто]');return url.href;}}catch{}return text;});
  return v;
 }));
 return sanitizePrejudgeArtifact({type:'judge_result',key:'0'.repeat(64),payload:scrubbed}).payload;
}
export function openStore(path){
 if(path!==':memory:')mkdirSync(dirname(path),{recursive:true});
 const db=new DatabaseSync(path);db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
 CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY,value TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,lead_id INTEGER NOT NULL,history_id TEXT NOT NULL,lose_date TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('collect','analyze')),status TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
  lease TEXT,error TEXT,result_json TEXT,UNIQUE(lead_id,history_id,mode));
 CREATE TABLE IF NOT EXISTS artifacts(id INTEGER PRIMARY KEY,job_id TEXT NOT NULL REFERENCES jobs(id),type TEXT NOT NULL,
  artifact_key TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS artifacts_job ON artifacts(job_id,id);
 CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES jobs(id),kind TEXT NOT NULL,
  model TEXT,started_at TEXT NOT NULL,finished_at TEXT,status TEXT NOT NULL,usage_json TEXT);
 CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY,job_id TEXT,event TEXT NOT NULL,details TEXT,created_at TEXT NOT NULL);
 INSERT OR IGNORE INTO metadata VALUES('schema_version','1');`);
 if(db.prepare("SELECT value FROM metadata WHERE key='schema_version'").get().value==='1'){
  db.exec('BEGIN IMMEDIATE');try{
   for(const row of db.prepare('SELECT id,payload FROM artifacts').all())db.prepare('UPDATE artifacts SET payload=? WHERE id=?').run(JSON.stringify(clean(JSON.parse(row.payload))),row.id);
   db.prepare("UPDATE metadata SET value='2' WHERE key='schema_version'").run();db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');db.close();throw error;}
 }
 const instant=()=>new Date().toISOString();
 const event=(job,event,details={})=>db.prepare('INSERT INTO events(job_id,event,details,created_at) VALUES(?,?,?,?)').run(job,event,JSON.stringify(clean(details)),instant());
 // После падения процесс не повторяет платный запрос с неизвестным исходом.
 db.prepare("UPDATE jobs SET status='needs_review',error='Процесс прервался; сохранённые материалы доступны',lease=NULL WHERE status='running'").run();
 return {
  db,close:()=>db.close(),
  enqueue(t,mode='collect'){
   if(!['collect','analyze'].includes(mode)||!Number.isSafeInteger(t.leadId)||t.leadId<=0||!/^[1-9]\d*$/.test(t.historyId)||!Number.isFinite(Date.parse(t.loseDate)))throw Error('Некорректное задание');
   const existing=db.prepare('SELECT * FROM jobs WHERE lead_id=? AND history_id=? AND mode=?').get(t.leadId,t.historyId,mode);
   if(existing){if(existing.lose_date!==t.loseDate)throw Error('Коллизия перехода');return {created:false,job:existing};}
   const id=randomUUID(),now=instant();
   db.prepare('INSERT INTO jobs(id,lead_id,history_id,lose_date,mode,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(id,t.leadId,t.historyId,t.loseDate,mode,'queued',now,now);
   event(id,'enqueued',{mode,lead_id:t.leadId});return {created:true,job:this.job(id)};
  },
  job:id=>db.prepare('SELECT * FROM jobs WHERE id=?').get(id),
  list:()=>db.prepare('SELECT id,lead_id,history_id,lose_date,mode,status,created_at,updated_at,error,result_json FROM jobs ORDER BY created_at DESC LIMIT 200').all(),
  page(cursor=null){
   let after=null;if(cursor){try{after=JSON.parse(Buffer.from(cursor,'base64url').toString());}catch{throw Error('Некорректная страница');}
    if(!Array.isArray(after)||after.length!==2||!Number.isFinite(Date.parse(after[0]))||!/^[-a-f0-9]{36}$/.test(after[1]))throw Error('Некорректная страница');}
   const rows=after?db.prepare('SELECT * FROM jobs WHERE created_at<? OR (created_at=? AND id<?) ORDER BY created_at DESC,id DESC LIMIT 51').all(after[0],after[0],after[1]):db.prepare('SELECT * FROM jobs ORDER BY created_at DESC,id DESC LIMIT 51').all();
   const items=rows.slice(0,50),last=items.at(-1);return {items,next:rows.length>50?Buffer.from(JSON.stringify([last.created_at,last.id])).toString('base64url'):null};
  },
  stats:()=>db.prepare(`SELECT count(*) AS total,
   coalesce(sum(json_extract(result_json,'$.verdict')='неправомерен'),0) AS unlawful,
   coalesce(sum(json_extract(result_json,'$.verdict')='правомерен'),0) AS lawful,
   coalesce(sum(status IN ('blocked','needs_review') OR json_extract(result_json,'$.verdict')='недостаточно_данных'),0) AS review FROM jobs`).get(),
  counts:()=>db.prepare('SELECT status,count(*) AS count FROM jobs GROUP BY status').all(),
  claim(){
   const lease=randomUUID();const row=db.prepare("UPDATE jobs SET status='running',lease=?,updated_at=? WHERE id=(SELECT id FROM jobs WHERE status='queued' ORDER BY created_at,id LIMIT 1) AND status='queued' RETURNING *").get(lease,instant());
   if(row)event(row.id,'started');return row;
  },
  retry(id){
   const row=db.prepare(`UPDATE jobs SET status='queued',error=NULL,updated_at=? WHERE id=?
    AND status IN ('blocked','waiting','needs_review') AND NOT EXISTS(SELECT 1 FROM attempts WHERE job_id=jobs.id)
    RETURNING id,status`).get(instant(),id);
   if(!row)throw Error('Повтор не разрешён: проверьте состояние и оплаченные попытки');
   event(id,'manual_retry');return row;
  },
  check(job){const row=this.job(job.id);if(!row||row.status!=='running'||row.lease!==job.lease)throw Error('Аренда задания потеряна');},
  artifact(job,type,payload,key=randomUUID()){
   this.check(job);db.prepare('INSERT INTO artifacts(job_id,type,artifact_key,payload,created_at) VALUES(?,?,?,?,?)').run(job.id,type,key,JSON.stringify(clean(payload)),instant());return {saved:true};
  },
  artifacts:id=>db.prepare('SELECT type,artifact_key,payload,created_at FROM artifacts WHERE job_id=? ORDER BY id').all(id),
  attempt(job,kind,model){this.check(job);const id=randomUUID();db.prepare('INSERT INTO attempts(id,job_id,kind,model,started_at,status) VALUES(?,?,?,?,?,?)').run(id,job.id,kind,model,instant(),'started');return id;},
  settle(id,status,usage={}){db.prepare('UPDATE attempts SET status=?,finished_at=?,usage_json=? WHERE id=? AND status=\'started\'').run(status,instant(),JSON.stringify(clean(usage)),id);},
  finish(job,status,result,error=null){
   this.check(job);db.prepare('UPDATE jobs SET status=?,result_json=?,error=?,updated_at=?,lease=NULL WHERE id=? AND lease=?').run(status,JSON.stringify(clean(result)),error,instant(),job.id,job.lease);event(job.id,'finished',{status,error});
  },event,
 };
}
