import test from 'node:test';
import assert from 'node:assert/strict';
import {pollPilotRefusals} from '../../app/src/pilot/live-poll.mjs';

const cutoff='2026-11-12T00:00:00.000Z',time='2026-12-03T11:00:00.000Z';
const key=id=>`bitrix24:deal-stage-history:${id}`;
function fixture(){
 const jobs=new Map(),calls=[],issues=[];
 const rows=[{ID:'101',OWNER_ID:103787,CATEGORY_ID:23,STAGE_ID:'C23:LOSE',CREATED_TIME:time},
   {ID:'102',OWNER_ID:128072,CATEGORY_ID:23,STAGE_ID:'C23:LOSE',CREATED_TIME:time}];
 const histories=new Map(rows.map(x=>[x.OWNER_ID,[{...x},{ID:'30',STAGE_ID:'C23:NEW',CREATED_TIME:'2026-11-10T00:00:00Z'}]]));
 const bitrix={async request(method,body){calls.push({method,body});
  if(method==='crm.deal.get')return {result:{ID:body.id,STAGE_ID:'C23:LOSE'}};
  if(method==='crm.stagehistory.list'&&body.filter.OWNER_ID){const items=histories.get(body.filter.OWNER_ID);return {result:{items},total:items.length};}
  if(method==='crm.stagehistory.list'){
   assert.equal(body.filter.CATEGORY_ID,23);assert.equal(body.filter.STAGE_ID,'C23:LOSE');
   assert.equal(body.filter['>=CREATED_TIME'],cutoff);assert.equal(body.start,0);
   const eligible=rows.filter(x=>BigInt(x.ID)>BigInt(body.filter['>ID']));
   return {result:{items:eligible.slice(0,50)},total:eligible.length,...(eligible.length>50?{next:50}:{})};
  }
  throw Error('неожиданный метод');
 }};
 const queue={async enqueue(job){const created=!jobs.has(job.requestKey);jobs.set(job.requestKey,job);return {created};}};
 return {bitrix,queue,jobs,rows,calls,histories,issues,enabledAt:cutoff,
  findKnown:async events=>new Set(events.filter(x=>jobs.has(x.requestKey)).map(x=>x.requestKey)),
  onIssue:async issue=>issues.push(issue)};
}
test('повторный проход читает только историю переходов без повторных карточек',async()=>{
 const f=fixture();assert.equal((await pollPilotRefusals(f)).queued,2);
 const count=f.calls.length;const next=await pollPilotRefusals(f);
 assert.equal(next.queued,0);assert.equal(next.alreadyQueued,2);assert.equal(f.calls.length-count,1);
 assert.deepEqual([...f.jobs.values()].map(x=>[x.dealId,x.triggerType,x.silent]),[[103787,'live',false],[128072,'live',false]]);
});
test('несогласованная 103787 не блокирует следующую сделку и повторяется после восстановления истории',async()=>{
 const f=fixture();f.histories.get(103787)[0].STAGE_ID='C23:FINAL_INVOICE';
 const result=await pollPilotRefusals(f);
 assert.equal(result.status,'partial');assert.equal(result.queued,1);assert.ok(f.jobs.has(key(102)));
 assert.deepEqual(f.issues,[{deal_id:103787,history_id:'101',code:'stage_history_mismatch'}]);
 f.histories.get(103787)[0].STAGE_ID='C23:LOSE';
 assert.equal((await pollPilotRefusals(f)).queued,1);assert.equal(f.jobs.size,2);
});
test('ошибка API карточки не раскрывает секрет и не блокирует соседнюю',async()=>{
 const f=fixture(),request=f.bitrix.request;
 f.bitrix.request=async(method,body)=>{if(method==='crm.deal.get'&&body.id===103787)throw Error('https://secret.invalid/token');return request(method,body);};
 const result=await pollPilotRefusals(f);assert.equal(result.queued,1);assert.equal(result.errors[0].code,'unexpected_error');
 assert.doesNotMatch(JSON.stringify(result),/secret|token/);
});
test('неполная страница не маскируется успехом',async()=>{
 const f=fixture();f.bitrix.request=async()=>({result:{items:[]},total:2});
 await assert.rejects(pollPilotRefusals(f),/полнота/);assert.equal(f.jobs.size,0);
});
test('пагинация по ID читает все страницы и отклоняет повтор предыдущей',async()=>{
 const f=fixture();f.rows.length=0;
 for(let id=1;id<=51;id++){const row={ID:String(id),OWNER_ID:id,CATEGORY_ID:23,STAGE_ID:'C23:LOSE',CREATED_TIME:time};f.rows.push(row);f.histories.set(id,[row]);}
 assert.equal((await pollPilotRefusals(f)).queued,51);
 assert.deepEqual(f.calls.filter(x=>x.body.filter?.['>ID']).map(x=>x.body.filter['>ID']),['0','50']);
 const g=fixture();g.bitrix.request=async()=>({result:{items:[g.rows[0],g.rows[0]]},total:2});
 await assert.rejects(pollPilotRefusals(g),/переход/);
});
test('старые даты или чужая воронка в ответе фильтра не запускают разбор',async()=>{
 for(const field of [{CREATED_TIME:'2026-01-01T00:00:00Z'},{CATEGORY_ID:7},{STAGE_ID:'C23:WON'}]){
  const f=fixture();Object.assign(f.rows[0],field);await assert.rejects(pollPilotRefusals(f),/переход/);assert.equal(f.jobs.size,0);
 }
});
test('старый переход при повторном отказе не подменяется новым',async()=>{
 const f=fixture();f.histories.get(103787)[0].ID='999';
 const result=await pollPilotRefusals(f);assert.equal(result.ignored,1);assert.equal(result.queued,1);assert.ok(!f.jobs.has(key(101)));
});
test('выход из отказа не создаёт задание; поздняя история появляется в следующем проходе',async()=>{
 const f=fixture(),request=f.bitrix.request;
 f.bitrix.request=async(method,body)=>method==='crm.deal.get'&&body.id===103787?{result:{STAGE_ID:'C23:NEW'}}:request(method,body);
 assert.equal((await pollPilotRefusals(f)).ignored,1);
 f.bitrix.request=request;assert.equal((await pollPilotRefusals(f)).queued,1);
 const row={...f.rows[0],ID:'100',OWNER_ID:5};f.rows.unshift(row);f.histories.set(5,[row]);
 assert.equal((await pollPilotRefusals(f)).queued,1);
});
test('ошибка БД и неизвестный COMMIT не проглатываются как ошибка карточки',async()=>{
 const f=fixture();f.queue.enqueue=async()=>{throw Error('commit failed');};
 await assert.rejects(pollPilotRefusals(f),/commit/);assert.equal(f.issues.length,0);
});
test('чужие сохранённые события не допускаются',async()=>{
 const f=fixture();f.findKnown=async()=>new Set(['not-this-page']);
 await assert.rejects(pollPilotRefusals(f),/сохранённые/);
});
test('предел страниц сигнализирует неполный проход',async()=>{
 const f=fixture(),request=f.bitrix.request;
 f.bitrix.request=async(method,body)=>method==='crm.stagehistory.list'&&!body.filter.OWNER_ID
  ?{result:{items:f.rows},total:3,next:2}:request(method,body);
 await assert.rejects(pollPilotRefusals({...f,maxPages:1}),/предел страниц/);
});
