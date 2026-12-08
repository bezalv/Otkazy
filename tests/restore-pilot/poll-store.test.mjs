import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPilotPollStore } from '../../app/src/pilot/poll-store.mjs';
import { pollErrorCode } from '../../app/src/pilot/poll-diagnostics.mjs';
import { prepareRuntime } from '../../app/src/runtime.mjs';

const {PGlite}=await import(pathToFileURL(resolve('tmp/pgtest/node_modules/@electric-sql/pglite/dist/index.js')));
test('журнал сохраняет ход, частичный сбой и восстановление; RLS закрывает публичный доступ',async t=>{
 const db=new PGlite();t.after(()=>db.close());
 await db.exec('create role anon; create role authenticated; create table lost_processing_jobs(request_key text, deal_id bigint, lose_date timestamptz);');
 await db.exec(readFileSync('supabase/migrations/20261208044835_lost_pilot_poll_journal.sql','utf8'));
 const store=createPilotPollStore(db),id=await store.start();
 const issue={deal_id:103787,history_id:'123',code:'stage_history_mismatch'};await store.issue(id,issue);
 await store.finish(id,{status:'partial',seen:2,queued:1,alreadyQueued:0,ignored:0},1200);
 const row=(await db.query('select * from lost_pilot_poll_runs where id=$1',[id])).rows[0];
 assert.equal(row.status,'partial');assert.equal(row.queued,1);assert.ok(row.finished_at);assert.deepEqual(row.issues,[issue]);
 const failed=await store.start();await store.fail(failed,Error('https://secret.invalid/key'),20);
 assert.equal((await db.query('select failure_code from lost_pilot_poll_runs where id=$1',[failed])).rows[0].failure_code,'unexpected_error');
 const event={requestKey:'bitrix24:deal-stage-history:123',dealId:103787,loseDate:'2026-12-03T11:00:00.000Z'};
 assert.equal((await store.findKnown([event])).size,0);
 await db.query('insert into lost_processing_jobs values($1,$2,$3)',[event.requestKey,event.dealId,event.loseDate]);
 assert.ok((await store.findKnown([event])).has(event.requestKey));
 await assert.rejects(store.findKnown([{...event,dealId:6}]),/подтверждены/);
 const access=(await db.query("select relrowsecurity,has_table_privilege('anon',oid,'SELECT') as anon,has_table_privilege('authenticated',oid,'SELECT') as auth from pg_class where relname='lost_pilot_poll_runs'")).rows[0];
 assert.deepEqual(access,{relrowsecurity:true,anon:false,auth:false});
});
test('коды безопасны и различают отказ Битрикса и неполную историю',()=>{
 assert.equal(pollErrorCode({message:'История ещё не подтверждает текущую стадию'}),'stage_history_mismatch');
 assert.equal(pollErrorCode({name:'BitrixError',status:401}),'bitrix_http_401');
 assert.equal(pollErrorCode({code:'OPERATION_TIME_LIMIT'}),'OPERATION_TIME_LIMIT');
 assert.equal(pollErrorCode({code:'secret.invalid',message:'private'}),'unexpected_error');
});
test('рабочий runtime пишет завершение прохода и его ошибку в PostgreSQL',async t=>{
 const db=new PGlite();t.after(()=>db.close());const at='2026-11-12T00:00:00.000Z';
 await db.exec('create role anon; create role authenticated; create table lost_live_config(id boolean,enabled_at timestamptz); create table lost_processing_jobs(request_key text, deal_id bigint, lose_date timestamptz);');
 await db.query('insert into lost_live_config values(true,$1)',[at]);
 await db.exec(readFileSync('supabase/migrations/20261208044835_lost_pilot_poll_journal.sql','utf8'));
 let broken=false;const diagnostics=[];
 const runtime=await prepareRuntime({pool:db,bitrixBaseUrl:'fixture',polzaKey:'fixture',deliveryMode:'pilot65',pilotEnabledAt:at,
  loadText:async()=> 'prompt',checkTools:async()=>({ok:true}),startStt:async()=>({healthy:async()=>true,close:async()=>{}}),
  onDiagnostic:x=>diagnostics.push(x),makeDependencies:()=>({queue:{enqueue:async()=>{throw Error('unexpected');}},
   bitrix:{request:async()=>{if(broken)throw Error('secret.invalid');return {result:{items:[]},total:0};}}})});
 t.after(()=>runtime.close());
 assert.equal((await runtime.pollPilot()).status,'ok');broken=true;await assert.rejects(runtime.pollPilot(),/secret/);
 const rows=(await db.query('select status,failure_code from lost_pilot_poll_runs order by started_at')).rows;
 assert.deepEqual(rows,[{status:'ok',failure_code:null},{status:'error',failure_code:'unexpected_error'}]);
 assert.equal(diagnostics[0].event,'pilot_poll_completed');assert.equal(diagnostics[1].event,'pilot_poll_failed');
 assert.doesNotMatch(JSON.stringify(diagnostics),/secret/);
});
