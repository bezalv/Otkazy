import test from 'node:test';
import assert from 'node:assert/strict';
import {inferChatRoles} from '../../app/src/analysis/chat-role-inference.mjs';
import {copyNeutralReactionTrust} from '../../app/src/analysis/chat-role-trust.mjs';
import {pgDecide,pgInitMarks,pgMarkComplete} from '../../app/src/rules/pipeline-gate.mjs';
import {buildCommunicationAnalytics} from '../../app/src/analysis/communication-analytics.mjs';
import {assembleFacts} from '../../app/src/analysis/facts-assembler.mjs';
import {parseJudgeResponse} from '../../app/src/agents/judge.mjs';
import {dsEvaluate} from '../../app/src/rules/data-sufficiency.mjs';

const date='2026-07-16T06:20:17Z',cutoff='2026-12-03T11:54:43Z';
const source=(changes={})=>({type:'chat',role:'unknown',direction:'unknown',text:'👍',date,
 chat_id:'1',session_id:'2',message_id:'3',connector_id:'wz_test',_wazzup_author_ambiguous:true,...changes});
const reply={choices:[{finish_reason:'stop',message:{content:JSON.stringify({roles:[{id:'m001',role:'unknown',impact:'material_or_unclear'}]})}}]};
async function infer(item=source()){return inferChatRoles({communications:[item],cutoff,client:{complete:async()=>reply}});}
function sources(){const s=pgInitMarks();for(const k of Object.keys(s))pgMarkComplete(s,k,1);return s;}
const gate=communications=>pgDecide({communications,sources:sources(),allowNonmaterialUnknown:true});

test('неизвестный 👍 проходит как неизвестная реакция; ответ и оценка модели не подменяются',async()=>{
 const original=source(),result=await infer(original),event=result.communications[0];
 assert.equal(event.role,'unknown');assert.equal(event.direction,'unknown');
 assert.equal(event._unattributed_reaction,true);assert.equal(original._unattributed_reaction,undefined);
 assert.equal(result.stats.unresolved,1);assert.equal(result.stats.nonmaterial_unknown,0);
 assert.equal(result.evidence[0].messages[0].impact,'material_or_unclear');
 assert.equal(result.evidence[0].messages[0].nonmaterial_unknown,false);
 assert.equal(gate([event]).block,false);
 assert.equal(gate([JSON.parse(JSON.stringify(event))]).kind,'author_ambiguous');
 assert.equal(gate([copyNeutralReactionTrust(event,{...event})]).block,false);
 event.text='👍 согласен';assert.equal(gate([event]).kind,'author_ambiguous');
});

test('содержательный текст, отрицательная реакция, голосовое и вложения не получают допуск',async()=>{
 for(const changes of [{text:'нет'},{text:'да'},{text:'👍 согласен'},{text:'👎'},
  {_has_files:true},{_has_audio:true},{transcript:'текст'}, {file_id:'7'}, {_chat_connector_unknown:true}]){
  const result=await infer(source(changes));
  assert.equal(result.communications[0]._unattributed_reaction,undefined,JSON.stringify(changes));
  assert.equal(gate(result.communications).block,true);
 }
 const stale=await infer(source({date:'2026-12-04T00:00:00Z'}));
 assert.equal(stale.communications[0]._unattributed_reaction,undefined);
});

test('реакция остаётся неизвестным фактом; метрики сторон неопределены, данных для отказа нет',async()=>{
 const {communications}=await infer();
 const analytics=buildCommunicationAnalytics({deal_id:10,lose_date:cutoff,communications},Date.parse(cutoff));
 assert.equal(analytics.comm_analytics.chats_client,null);
 assert.equal(analytics.comm_analytics.chats_unanswered_by_client,null);
 assert.equal(analytics.comm_analytics.chat_unknown_nonmaterial.source,'unknown_author_reaction');
 const prepared=assembleFacts(analytics,'Промпт'),fact=prepared.facts_packet.facts.find(f=>f.source==='chat');
 assert.equal(fact.actor,'unknown');assert.equal(fact.content,'👍');assert.equal(fact.unknown_author_reaction,true);
 assert.equal(dsEvaluate([fact]).enough,false);
 const judge={verdict:'правомерен',verdict_reason_short:'Отказ',closure_reason_class:'other',recoverable_level:null,
 misplaced:false,correct_stage:null,exact_reason:'Причина',manager_mistakes:[],key_signals:[],questions_for_manager:[],
 risk_factors:['client_statement','manager_statement','absence','metric','crm_comment'].map(proof_type=>({factor:'Вывод',proof_type,proof_fact_ids:[fact.fact_id]}))};
 const response={choices:[{message:{content:JSON.stringify(judge)}}]};
 const parsed=parseJudgeResponse(response,prepared,'Промпт',Date.parse(cutoff));
 assert.equal(parsed.proof_errors_count,5);
 assert.equal(parsed.proof_warnings.filter(w=>w.code==='unknown_nonmaterial_as_statement').length,5);
});
