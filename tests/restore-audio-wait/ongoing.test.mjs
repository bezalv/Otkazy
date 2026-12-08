import test from 'node:test';
import assert from 'node:assert/strict';
import { awAssess } from '../../app/src/audio-wait/index.mjs';
import { scopeCollectionAtLose } from '../../app/src/collect/temporal-scope.mjs';
import { processDeal } from '../../app/src/process-deal.mjs';
const lost='2026-10-27T11:17:06Z', enabled='2026-10-01T00:00:00Z';
const now=Date.parse('2026-10-27T11:23:52Z');
const call={ID:'1658188',PROVIDER_ID:'VOXIMPLANT_CALL',COMPLETED:'Y',ORIGIN_ID:'VI_real',
  CREATED:'2026-10-27T11:14:20Z',START_TIME:'2026-10-27T11:14:20Z',END_TIME:'2026-10-27T11:27:23Z',FILES:[]};
test('126750: будущий конец реального звонка означает ожидание даже с URL',()=>{
  for(const files of [[],[{url:'https://example.test/record'}]]){
    const r=awAssess([{...call,FILES:files}],lost,enabled,null,now);
    assert.equal(r.state,'waiting');assert.equal(r.queue.observations[call.ID].waiting_for,'call_completion');
  }
});
test('после окончания сначала ждём файл, потом разрешаем продолжение; срок не сбрасывается',()=>{
  const first=awAssess([call],lost,enabled,null,now),saved={...first.queue,state:'waiting'};
  const later=now+600000;
  const missing=awAssess([call],lost,enabled,saved,later);
  assert.equal(missing.state,'waiting');assert.equal(missing.queue.observations[call.ID].waiting_for,'recording');
  assert.equal(missing.queue.first_seen_at,first.queue.first_seen_at);
  assert.equal(awAssess([{...call,FILES:[{url:'https://example.test/record'}]}],lost,enabled,saved,later).state,'ready');
});
test('живой незавершённый вызов с ID телефонии ожидается; будущая плановая задача — нет',()=>{
  assert.equal(awAssess([{...call,COMPLETED:'N',END_TIME:null}],lost,enabled,null,now).state,'waiting');
  assert.equal(awAssess([{...call,COMPLETED:'N',ORIGIN_ID:'',START_TIME:'2026-10-28T11:14:20Z'}],lost,enabled,null,now).state,'ready');
});
test('126750: начавшийся до отказа звонок допускается целиком с явной отметкой',()=>{
  const c={deal_data:{lose_date:lost},raw:{calls:[call],comments:[],tasks:[],sessions:[]}};
  assert.equal(scopeCollectionAtLose(c,{forAudioWait:true}).error,undefined);
  assert.equal(scopeCollectionAtLose(c).collection.raw.calls[0]._crosses_lose_date,true);
});
test('рабочий обработчик ставит продолжающийся разговор в очередь, не вызывает судью и перечитывает его позже',async()=>{
  let observed=call, paid=0, reads=0;
  const bitrix={async request(method,body){
    if(method==='crm.deal.userfield.list')return {result:[{LIST:[]}]};
    if(method==='crm.deal.get')return {result:{ID:'126750',STAGE_ID:'C23:LOSE'}};
    if(method==='crm.stagehistory.list')return {result:{items:[{ID:'101',STAGE_ID:'C23:LOSE',CREATED_TIME:lost}]}};
    if(method==='crm.activity.list'){if(body.filter.TYPE_ID){reads++;return {result:[observed]};}return {result:[]};}
    if(method==='imopenlines.crm.chat.get'||method==='crm.timeline.comment.list')return {result:[]};
    if(method==='tasks.task.list')return {result:{tasks:[]}};
    throw Error(method);
  }};
  const args={dealId:126750,bitrix,nowMs:now,wait:async()=>{},audioWaitEnabledAt:enabled,
    judgeSystemPrompt:'test',writerSystemPrompt:'test',llm:{complete:async()=>{paid++;throw Error('paid');}}};
  const first=await processDeal(args);assert.equal(first.status,'waiting');assert.equal(paid,0);
  observed={...call,SETTINGS:{RECORD_URL:'https://example.test/record?fileId=1688896'}};
  let transcription=0;
  const second=await processDeal({...args,nowMs:now+600000,savedAudioWait:{...first.audioWait.queue,state:'waiting'},
    transcribe:async request=>{transcription++;assert.equal(request.activity_id,'1658188');return {success:false,error:'Тестовая ошибка STT'};}});
  assert.equal(transcription,1);assert.equal(second.status,'blocked');
  assert.doesNotMatch(second.pipelineGate.pipeline_error,/пересекает/);
  assert.equal(reads,2);assert.equal(paid,0);
});
