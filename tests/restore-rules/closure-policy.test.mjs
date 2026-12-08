import test from 'node:test';
import assert from 'node:assert/strict';
import { closureContactMetrics, CLOSURE_POLICY_VERSION, factoryReason } from '../../app/src/rules/closure-policy.mjs';
import { dsEvaluate } from '../../app/src/rules/data-sufficiency.mjs';
import { runAgents } from '../../app/src/agents/index.mjs';
import { assembleFacts } from '../../app/src/analysis/facts-assembler.mjs';
import { processDeal } from '../../app/src/process-deal.mjs';
const cutoff='2026-12-08T10:00:00Z';
const time=h=>new Date(Date.parse(cutoff)+h*3600000).toISOString();
const miss=(h,id=String(h))=>({type:'call',date:time(h),activity_id:id,provider:'VOXIMPLANT_CALL',
 direction:'outgoing',duration_seconds:0,_recording_wait_exempt_reason:'missed_call'});
const msg=(h,actor='manager',source='chat')=>({fact_id:'f'+String(100-h),source,actor,ts:time(h),content:'Обсудим заказ'});
const calc=(calls=[],facts=[])=>closureContactMetrics(calls,facts,cutoff);
test('четыре недозвона, а не три; дубли активности не увеличивают счётчик',()=>{
 assert.equal(calc([-4,-3,-2].map(x=>miss(x))).policy_ignore_eligible,false);
 const calls=[-4,-3,-2,-1].map(x=>miss(x));assert.equal(calc(calls).policy_ignore_by_calls,true);
 assert.equal(calc([...calls,calls[0]]).policy_unanswered_calls,4);
});
test('ответ клиента в любом канале сбрасывает предыдущую цепочку',()=>{
 const calls=[-4,-3,-2,-1].map(x=>miss(x));
 for(const source of ['chat','chat_voice_transcript','screenshot_chat']) {
   const value=calc(calls,[msg(-2.5,'client',source)]);
   assert.equal(value.policy_ignore_eligible,false);assert.equal(value.policy_unanswered_calls,2);
 }
});
test('успешный входящий и исходящий, даже короткий, обнуляют игнор',()=>{
 for(const direction of ['incoming','outgoing']) {
  const calls=[-4,-3,-2,-1].map(x=>miss(x));calls.push({type:'call',date:time(-0.5),direction,
   transcript_client_text:'Да, расчёт получил, ещё выбираю.',duration_seconds:5});
  assert.equal(calc(calls,[msg(-100)]).policy_ignore_eligible,false);
 }
});
test('неизвестный разговор и короткая запись без текста не доказывают игнор',()=>{
 for(const extra of [{type:'call',date:time(-0.5),duration_seconds:200},
  {type:'call',date:time(-0.5),duration_seconds:3},
  {...miss(-0.5),_recording_wait_exempt_reason:null,transcription_coverage:{status:'incomplete'}}])
  assert.equal(calc([...[-4,-3,-2,-1].map(x=>miss(x)),extra],[msg(-100)]).policy_ignore_eligible,false);
});
test('входящий недозвон не считается ни исходящей попыткой, ни успешным разговором',()=>{
 const incoming={...miss(-0.5),direction:'incoming'};
 assert.equal(calc([...[-3,-2,-1].map(x=>miss(x)),incoming]).policy_ignore_eligible,false);
 assert.equal(calc([...[-4,-3,-2,-1].map(x=>miss(x)),incoming]).policy_ignore_eligible,true);
});
test('четыре полных суток; повторное напоминание не сбрасывает ожидание, ответ сбрасывает',()=>{
 assert.equal(calc([],[msg(-95.99)]).policy_ignore_by_message,false);
 assert.equal(calc([],[msg(-96)]).policy_ignore_by_message,true);
 assert.equal(calc([],[msg(-100),msg(-2)]).policy_ignore_by_message,true);
 assert.equal(calc([],[msg(-100),msg(-2,'client'),msg(-1)]).policy_ignore_eligible,false);
});
test('по обрезанному скриншоту нельзя доказать отсутствие ответа; неизвестный автор не клиент',()=>{
 assert.equal(calc([],[msg(-100,'manager','screenshot_chat')]).policy_ignore_eligible,false);
 assert.equal(calc([],[msg(-100),msg(-1,'unknown')]).policy_ignore_eligible,false);
 assert.equal(calc([],[msg(-100),{...msg(-1,'client'),ts:null}]).policy_ignore_eligible,false);
});
test('поздние отдельные события не меняют исторический счётчик',()=>{
 assert.equal(calc([-4,-3,-2,-1].map(x=>miss(x)),[msg(1,'client')]).policy_ignore_eligible,true);
});
test('короткий комментарий и подтверждённый игнор проходят отсечку без длинного диалога',()=>{
 const packet={policy_version:CLOSURE_POLICY_VERSION,metrics:calc([],[msg(-100)])};
 assert.equal(dsEvaluate([],packet).enough,true);
 assert.equal(dsEvaluate([{source:'crm_comment',actor:'manager',content:'Кредит не дали'}],{policy_version:CLOSURE_POLICY_VERSION}).enough,true);
});
for(const reason of ['3113','3123','3133'])test('причина '+reason+' решается до сбора/LLM без выдуманной полноты',async()=>{
 const methods=[];const bitrix={async request(method){methods.push(method);
  if(method==='crm.deal.userfield.list')return {result:[{LIST:[{ID:reason,VALUE:reason==='3133'?'Сотрудник':reason==='3113'?'Не производим':'Отказано заводом'}]}]};
  if(method==='crm.deal.get')return {result:{ID:'42',STAGE_ID:'C23:LOSE',UF_CRM_1584703948317:reason}};
  if(method==='crm.stagehistory.list')return {result:{items:[{ID:'101',STAGE_ID:'C23:LOSE',CREATED_TIME:cutoff}]}};
  throw Error(method);
 }};
 const r=await processDeal({dealId:42,bitrix,judgeSystemPrompt:'test',nowMs:Date.parse(cutoff)+600000});
 assert.equal(methods.length,3);assert.equal(r.collection._sources.calls.complete,false);
 if(reason==='3133')assert.equal(r.status,'skipped_by_reason');
 else {assert.equal(r.status,'processed');assert.equal(r.analysis.multi_agent_analysis.verdict,'правомерен');
  assert.equal(r.analysis.prompt_version,CLOSURE_POLICY_VERSION);assert.equal(r.analysis.llm_meta.total_tokens,0);}
});
test('причина нашей компании распознаётся по проверенному ID после переименования',()=>{
 assert.equal(factoryReason({lose_reason_id:'3123',lose_reason:'переименовано'}),'Отказано заводом');
 assert.equal(factoryReason({lose_reason:'Дорого'}),null);
});
test('новая цепочка принимает CRM как основание, сохраняет источник и не вызывает писателя',async()=>{
 const prepared=assembleFacts({deal_id:42,lose_date:cutoff,communications:[{type:'comment',date:time(-1),text:'Клиент заказал у других'}]},'test');
 prepared._data_enough=true;const id=prepared.facts_packet.facts[0].fact_id;
 let calls=0;const r=await runAgents({prepared,pipelineGate:{block:false},analytics:{},writerSystemPrompt:'test',client:{async complete(){calls++;return {content:JSON.stringify({
 verdict:'правомерен',verdict_reason_short:'по комментарию менеджера',exact_reason:'Менеджер сообщил, что клиент заказал у других',closure_reason_class:'competitor',
 misplaced:false,correct_stage:null,recoverable_level:'низкий',technical_case:false,manager_mistakes:[],questions_for_manager:['что делали?'],key_signals:[],
 risk_factors:[{factor:'Заказал у других по комментарию',proof_fact_ids:[id],proof_type:'crm_comment'}]})};}}});
 assert.equal(r.pipeline_error,undefined);assert.equal(calls,1);assert.equal(r.multi_agent_analysis.writer_model,null);
 assert.deepEqual(r.multi_agent_analysis.manager_mistakes,[]);assert.deepEqual(r.multi_agent_analysis.questions_for_manager,[]);
 assert.equal(r.multi_agent_analysis.recoverable_level,null);
});
