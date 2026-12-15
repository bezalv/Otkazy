import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createJobQueue } from '../../app/src/queue/index.mjs';
import { decideWithRetry, retryKind } from '../../app/src/retry/failure.mjs';
import { toPersistenceResult } from '../../app/src/worker/run-job.mjs';

test('повтор разрешён только для временных сбоев без неопределённого авторства',()=>{
  const sources=Object.fromEntries(['calls','comments','tasks','openlines'].map(k=>[k,{complete:true}]));
  const gate=(calls)=>decideWithRetry({sources,recognition:{calls}});
  const error={retryable:true,technical_failure:true,step:'pass1_stereo',error:'HTTP 503'};
  const blocked={status:'blocked',pipelineGate:gate([error])};
  assert.equal(retryKind(blocked),'recognition');
  assert.equal(toPersistenceResult({deal_id:3},blocked).pilot_retry_kind,'recognition');
  assert.equal(toPersistenceResult({deal_id:3},{...blocked,chatRoleInferenceUnaccounted:true}).pilot_retry_kind,undefined);
  assert.equal(retryKind({...blocked,pipelineGate:gate([error,{...error,retryable:false}])}),null);
  assert.equal(retryKind({...blocked,pipelineGate:gate([{...error,step:'activity_id'}])}),null);
  assert.equal(retryKind({...blocked,pipelineGate:{kind:'author_ambiguous',retryable:true}}),null);
  assert.equal(retryKind({status:'error',analysis:{pipeline_error:'причина HTTP 503'}}),null);
  assert.equal(retryKind({status:'error',analysis:{pipeline_error:'сбой',retryable:true}}),'model');
  assert.equal(retryKind({status:'error',collection:{_status:'error',retryable:true}}),'bitrix');
});

const path='tmp/pgtest/node_modules/@electric-sql/pglite/dist/index.js';
test('повтор пилота в PostgreSQL учитывает переход, бюджет, окно, очередь и новую успешную попытку',
  {skip:!existsSync(path)},async t=>{
  const {PGlite}=await import(pathToFileURL(path).href);
  const db=new PGlite();t.after(()=>db.close());
  await db.exec(`create role anon; create role authenticated;
    create table lost_deal_analyses(id bigint primary key, deal_id bigint,processed_at timestamptz,pipeline_error text,ai_judge_json jsonb);
    create table lost_audio_wait(deal_id bigint,state text);
    create view lost_pipeline_attention as select deal_id,max(processed_at) last_attempt_at,
      count(*) failed_attempts,count(*)<3 retry_eligible from lost_deal_analyses group by deal_id
      having (array_agg(pipeline_error order by processed_at desc))[1] is not null;`);
  await db.exec(readFileSync('db/proposals/worker-migration-fixtures/20261105052525_lost_processing_jobs.sql','utf8'));
  const queue=createJobQueue(db,{pilotEnabledAt:'2026-12-01T00:00:00Z'});
  const due=async()=> (await queue.enqueueDuePilotRetry()).created;
  await assert.rejects(createJobQueue(db).enqueueDuePilotRetry());
  const {job}=await queue.enqueue({requestKey:'bitrix24:deal-stage-history:111',dealId:42,
    triggerType:'live',loseDate:'2026-12-10T05:00:00Z',screenshots:false});
  await db.exec("update lost_processing_jobs set status='done'");
  await db.query("insert into lost_deal_analyses values (1,42,now(),'ошибка',null,$1)",[job.id]);
  await db.exec("update lost_deal_analyses set processed_at=now()-interval '1 hour'");
  assert.equal(await due(),false);
  await db.exec(`update lost_deal_analyses set processed_at=now(),ai_judge_json='{"pilot_retry_kind":"recognition"}'`);
  assert.equal(await due(),false);
  await db.exec(`update lost_deal_analyses set processed_at=now()-interval '8 hours';
    insert into lost_audio_wait values(42,'waiting')`);
  assert.equal(await due(),false);
  await db.exec(`delete from lost_audio_wait;
    insert into lost_processing_jobs(id,deal_id,request_key,trigger_type,lose_date)
    values(gen_random_uuid(),9,'nightly:other','nightly','2026-12-10'),(gen_random_uuid(),8,'manual:test','manual','2026-12-10')`);
  assert.equal(await queue.claim(),null);
  assert.equal(await due(),true);
  assert.equal(await due(),false);
  const first=await queue.claim();
  assert.equal(first.request_key,'nightly:pilot:1');
  assert.equal(first.origin_stage_history_id,'111');
  assert.equal(first.silent,false);assert.equal(first.screenshots,false);
  assert.equal(await queue.finishObsoleteNightly(first.id,first.lease_token),false);
  await db.exec(`update lost_processing_jobs set status='done',lease_token=null,lease_until=null where deal_id=42`);
  await db.query(`insert into lost_deal_analyses values(2,42,now()-interval '5 hours','сбой','{"pilot_retry_kind":"recognition"}',$1)`,[first.id]);
  assert.equal(await due(),false);
  await db.exec(`update lost_deal_analyses set ai_judge_json='{"pilot_retry_kind":"model"}',processed_at=now()-interval '3 hours' where id=2`);
  assert.equal(await due(),false);
  await db.exec("update lost_deal_analyses set processed_at=now()-interval '5 hours' where id=2");
  await db.exec(`insert into lost_processing_jobs(id,deal_id,request_key,trigger_type,lose_date,status)
    select gen_random_uuid(),50,'nightly:test:'||i,'nightly','2026-12-10','done' from generate_series(1,20) i`);
  assert.equal((await queue.enqueueDuePilotRetry()).budgetExhausted,true);
  await db.exec("delete from lost_processing_jobs where deal_id=50");
  assert.equal(await due(),true);
  const second=await queue.claim();
  assert.equal(second.request_key,'nightly:pilot:2');
  await db.exec("insert into lost_deal_analyses values(3,42,now(),null,null,null)");
  assert.equal(await queue.finishObsoleteNightly(second.id,second.lease_token),true);
  assert.equal(await due(),false);
});
