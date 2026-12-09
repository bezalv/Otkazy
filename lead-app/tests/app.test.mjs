import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createLeadClient,currentTransition,readPages} from '../src/bitrix.mjs';
import {openStore,clean} from '../src/store.mjs';
import {createHandler,start} from '../src/main.mjs';
import {collectDeal} from '../core/collect/index.mjs';
import {processDeal} from '../core/process-deal.mjs';
import {factoryReason,closureContactMetrics} from '../core/rules/closure-policy.mjs';
import {createWorker} from '../src/worker.mjs';
import {createRoleSessionContext,getRoleSessionContextScope} from '../core/worker/role-session-context.mjs';
import {normalizeCommunications} from '../core/collect/normalize.mjs';
const cutoff='2026-12-01T00:00:00.000Z';
function fixture(reason='3293',text='Дубль',comment='Клиент подтвердил, что уже заказал окна в другой компании. Продолжать покупку у нас не будет.'){
 const calls=[];
 const client=createLeadClient({transport:{async request(method,body){calls.push({method,body});
  assert.ok(!method.startsWith('crm.deal.'));
  if(method==='crm.lead.userfield.list'){assert.equal(body.filter.FIELD_NAME,'UF_CRM_1743476995176');return {result:[{LIST:[{ID:reason,VALUE:text}]}]};}
  if(method==='crm.lead.get')return {result:{ID:'101',TITLE:'Тестовое обращение',STATUS_ID:'JUNK',ASSIGNED_BY_ID:'20903',DATE_CREATE:'2026-11-01T00:00:00Z',UF_CRM_1743476995176:reason}};
  if(method==='crm.stagehistory.list'){assert.equal(body.entityTypeId,1);assert.ok(!body.select.includes('STAGE_ID'));return {total:2,result:{items:[{ID:'99',OWNER_ID:'101',STATUS_ID:'JUNK',CREATED_TIME:cutoff},{ID:'98',OWNER_ID:'101',STATUS_ID:'NEW',CREATED_TIME:'2026-11-01T00:00:00Z'}]}};}
  if(method==='crm.activity.list'){assert.equal(body.filter.OWNER_TYPE_ID,1);return {result:[]};}
  if(method==='crm.timeline.comment.list'){assert.equal(body.filter.ENTITY_TYPE,'lead');return {result:comment?[{ID:'88',CREATED:'2026-11-30T15:00:00Z',AUTHOR_ID:'11',COMMENT:comment}]:[]};}
  if(method==='imopenlines.crm.chat.get'){assert.equal(body.CRM_ENTITY_TYPE,'lead');return {result:[]};}
  if(method==='tasks.task.list'){assert.deepEqual(body.filter.UF_CRM_TASK,['L_101']);return {result:{tasks:[]}};}
  throw Error('Unexpected method '+method);
 }}});return {client,calls};
}

for(const [id,name] of Object.entries({'3985':'Поиск застройщиков','3951':'Потенциальный дилер','3421':'Дорого','3679':'Отказ от замера','2961':'Не производим','2963':'Передумал/не актуально','3409':'Заявку не оставлял','2967':'Спам','2969':'Игнор','3089':'Отказано заводом','3091':'Не устроили условия','3093':'Ошибся номером','3095':'Информация по заказу','3097':'Дополнительный контакт','3099':'Сотрудник','3169':'Сервис','3261':'Готовые окна','3293':'Дубль','3359':'Заказал у других','3449':'Бросает трубку','3689':'Потенциальный агент','3961':'Передано в другой отдел'})){
 test('Причина не пропускает сбор: '+name,async()=>{
  const {client,calls}=fixture(id,name);const result=await collectDeal({client,dealId:101,silent:true,now:Date.parse('2026-12-09'),requireCurrentHistory:true,expectedLoseDate:cutoff,expectedHistoryId:'99',wait:async()=>{}});
  assert.equal(result._status,'pending_normalization');assert.equal(result.deal_data.lead_id,101);assert.equal(result.deal_data.lose_reason,name);
  assert.ok(calls.some(c=>c.method==='crm.timeline.comment.list'));assert.equal(factoryReason(result.deal_data),null);
 });
}
test('Все изменения CRM и запросы к сделкам запрещены',async()=>{
 const client=createLeadClient({transport:{request:()=>assert.fail('Must not send')}});
 for(const method of ['crm.lead.update','crm.deal.get','im.notify.system.add','crm.timeline.comment.add','batch'])await assert.rejects(client.request(method,{}));
 await assert.rejects(client.request('crm.activity.list',{filter:{OWNER_TYPE_ID:2}}));
 await assert.rejects(client.request('crm.stagehistory.list',{entityTypeId:2}));
});
test('Переход привязан к лиду и истории',async()=>{const {client}=fixture();assert.deepEqual(await currentTransition(client,101),{leadId:101,historyId:'99',loseDate:cutoff,title:'Тестовое обращение',reasonId:'3293'});});
test('Неполная страница не маскируется под полный результат',async()=>{await assert.rejects(readPages({request:async()=>({result:[1],total:2})},'read',{}),/Неполная/);});
test('Повтор страницы останавливает сбор',async()=>{await assert.rejects(readPages({request:async()=>({result:[1],next:0})},'read',{}),/продолжение/);});
test('Пагинация читает следующую страницу',async()=>{assert.deepEqual(await readPages({request:async(_m,b)=>b.start?{result:[2],total:2}:{result:[1],total:2,next:1}},'read',{}),[1,2]);});
test('Очередь дедуплицирует событие и разделяет сбор от анализа',()=>{
 const s=openStore(':memory:'),t={leadId:101,historyId:'99',loseDate:cutoff};
 try{assert.equal(s.enqueue(t).created,true);assert.equal(s.enqueue(t).created,false);assert.equal(s.enqueue(t,'analyze').created,true);
 const job=s.claim();s.artifact(job,'raw_collection',{text:'доказательство'});s.finish(job,'collected',{verdict:null});assert.throws(()=>s.artifact(job,'bad',{}),/Аренда/);assert.equal(s.artifacts(job.id).length,1);
 assert.throws(()=>s.enqueue({...t,loseDate:'2026-12-02T00:00:00Z'}),/Коллизия/);
 }finally{s.close();}
});
test('Хранилище скрывает служебные ссылки и ключи в артефактах',()=>{const result=JSON.stringify(clean({download_url:'https://example.invalid/rest/65/secret/x',url:'https://example.invalid/?access_token=SECRET',authorization:'Bearer ABC'}));assert.ok(!result.includes('secret'));assert.ok(!result.includes('SECRET'));assert.ok(!result.includes('Bearer ABC'));});
test('Режим настройки не допускает включения автоматики или отправки',async()=>{for(const field of ['AUTO_PROCESSING','NOTIFICATIONS_ENABLED','CRM_WRITES_ENABLED'])await assert.rejects(start({[field]:'true'}),/настройки/);});
test('Рабочий контекст сессии принимает JUNK и entityTypeId=1',()=>{const {client}=fixture();const ctx=createRoleSessionContext({client,dealId:'101',transitionId:'99',cutoff,from:'2026-01-01T00:00:00.000Z'});assert.equal(getRoleSessionContextScope(ctx).dealId,'101');});
test('Реальный воркер сбора сохраняет материалы лида',async()=>{const s=openStore(':memory:');try{const {client}=fixture();const {job}=s.enqueue(await currentTransition(client,101));const worker=createWorker({store:s,bitrix:client});await worker.tick();assert.equal(s.job(job.id).status,'collected',JSON.stringify(s.list()));assert.ok(s.artifacts(job.id).length);assert.equal(s.db.prepare('SELECT count(*) AS n FROM attempts').get().n,0);}finally{s.close();}});
test('Ручной повтор разрешён до платных попыток и запрещён после неизвестного запроса',()=>{const s=openStore(':memory:');try{const t={leadId:101,historyId:'99',loseDate:cutoff};const {job}=s.enqueue(t);const first=s.claim();s.finish(first,'waiting',{audio_wait:{queue:{state:'waiting'}}});s.retry(job.id);const second=s.claim();s.attempt(second,'llm','openai/gpt-6-sol');s.finish(second,'needs_review',{});assert.throws(()=>s.retry(job.id),/Повтор/);}finally{s.close();}});
test('Ссылки в кавычках не повреждают сохранённый JSON',()=>{const x=clean({text:'Ссылка "https://example.invalid/rest/65/SECRET/x"'});assert.ok(!x.text.includes('SECRET'));assert.ok(x.text.includes('Ссылка'));});
test('HTTP: состояние доступно, создание заданий защищено, CRM endpoints отсутствуют',async()=>{
 const store=openStore(':memory:'),server=createServer(createHandler({store,bitrix:{},worker:{busy:false},operatorToken:'x'.repeat(40)}));
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
 try{const health=await(await fetch(base+'/health')).json();assert.equal(health.automatic,false);assert.equal(health.crm_writes,false);
 assert.equal((await fetch(base+'/api/jobs',{method:'POST',body:'{}'})).status,401);
 assert.equal((await fetch(base+'/api/jobs',{method:'POST',headers:{authorization:'Bearer '+'x'.repeat(40)},body:JSON.stringify({mode:'analyze',leadIds:[101]})})).status,409);
 assert.equal((await fetch(base+'/api/lead/update',{method:'POST'})).status,404);
 }finally{await new Promise(r=>server.close(r));store.close();}
});
for(const technical of [false,true])test('Полный проход: '+(technical?'технический лид сохраняет вердикт':'отказ по комментарию'),async()=>{
 const {client}=fixture(technical?'3169':'3359',technical?'Сервис':'Заказал у других',technical?'Обращение только по гарантийному ремонту выполненного заказа. Новый заказ клиент не обсуждает.':undefined);
 let modelCalls=0;
 const context=createRoleSessionContext({client,dealId:'101',transitionId:'99',cutoff,from:'2026-01-01T00:00:00.000Z'}),artifacts=[];
 const result=await processDeal({dealId:101,bitrix:client,silent:true,nowMs:Date.parse('2026-12-09'),expectedLoseDate:cutoff,expectedHistoryId:'99',audioWaitEnabledAt:'2026-01-01T00:00:00Z',
  semanticChatRoles:true,roleSessionContext:context,verifyLatestSession:context.verify,verifyFallbackSession:context.verify,prejudgeCheckLease:async()=>{},prejudgeCheckpoint:async({artifact})=>{artifacts.push(artifact);return {saved:true};},
  judgeSystemPrompt:await readFile(new URL('../prompts/judge.md',import.meta.url),'utf8'),writerSystemPrompt:'writer',resolveFile:()=>assert.fail(),transcribe:()=>assert.fail(),downloadFile:()=>assert.fail(),wait:async()=>{},
  llm:{async complete(body){modelCalls++;assert.equal(body.model,'openai/gpt-6-sol');const packet=JSON.parse(body.messages[1].content);const fact=packet.facts.find(f=>f.source==='crm_comment');assert.ok(fact);
   return {model:body.model,usage:{prompt_tokens:5,completion_tokens:5,total_tokens:10},choices:[{message:{content:JSON.stringify({verdict:'правомерен',verdict_reason_short:'Подтверждено материалами',exact_reason:'По конкретному комментарию менеджера.',technical_case:technical,closure_reason_class:'other',recoverable_level:null,misplaced:false,correct_stage:null,manager_mistakes:[],key_signals:[],questions_for_manager:[],risk_factors:[{factor:'Подтверждён характер обращения',proof_type:'crm_comment',proof_fact_ids:[fact.fact_id]}]})}}]};
  }}});
 assert.equal(result.status,'processed',JSON.stringify(result));assert.equal(result.analysis.multi_agent_analysis.verdict,'правомерен');assert.equal(result.analysis.multi_agent_analysis.technical_case,technical);assert.equal(modelCalls,1);
 assert.ok(!result.analysis.multi_agent_analysis.final_comment.includes('исключено'));
 assert.ok(artifacts.some(a=>a.type==='judge_input'));
});

for(const [modified,included] of [['2026-11-30T14:00:00Z',true],[cutoff,false],['2026-12-02T00:00:00Z',false]])test('Поле комментария и граница отказа: '+modified,async()=>{
 const base=fixture(),client={async request(method,body,options){const r=await base.client.request(method,body,options);if(method==='crm.lead.get')Object.assign(r.result,{COMMENTS:'Заказчик попросил закрыть заявку, окна уже приобрёл.',DATE_MODIFY:modified,MODIFY_BY_ID:'11'});return r;}};
 const collection=await collectDeal({client,dealId:101,silent:true,expectedLoseDate:cutoff,expectedHistoryId:'99',requireCurrentHistory:true,wait:async()=>{}});
 assert.equal(collection.raw.comments.some(x=>x._lead_card_field),included);
 const normalized=await normalizeCommunications({collection,temporalCutoff:cutoff,resolveFile:()=>assert.fail(),transcribeVoice:()=>assert.fail()});
 assert.equal(normalized.analysis_communications.filter(x=>x.comment_id==='lead_field_101').length,included?1:0);
 if(included){collection.raw.comments.find(x=>x._lead_card_field).ID='lead_field_102';await assert.rejects(normalizeCommunications({collection,temporalCutoff:cutoff}),/идентификатора/);}
});
test('Страницы и счётчики охватывают больше 50 заданий без потерь',()=>{
 const s=openStore(':memory:');try{for(let i=1;i<=120;i++)s.enqueue({leadId:i,historyId:String(i),loseDate:cutoff});
 let cursor=null,ids=[];do{const page=s.page(cursor);ids.push(...page.items.map(x=>x.id));cursor=page.next;}while(cursor);
 assert.equal(ids.length,120);assert.equal(new Set(ids).size,120);assert.equal(s.stats().total,120);
 }finally{s.close();}
});
test('Автоматическое резюме BitrixGPT не становится комментарием менеджера',async()=>{
 const base=fixture(),client={async request(method,body,options){const r=await base.client.request(method,body,options);if(method==='crm.lead.get')Object.assign(r.result,{COMMENTS:'[p]BitrixGPT\nКлиент заказал у других[/p]',DATE_MODIFY:'2026-11-30T00:00:00Z'});return r;}};
 const c=await collectDeal({client,dealId:101,silent:true,wait:async()=>{}});assert.equal(c._sources.comments.card_comment_scope,'ai_summary_excluded');assert.ok(!c.raw.comments.some(x=>x._lead_card_field));assert.ok(c.raw.lead.COMMENTS.includes('BitrixGPT'));
});
test('Секрет ссылки Bitrix _esd скрывается внутри строки',()=>{const value=clean({text:'Ссылка "https://example.invalid/a?_esd=PRIVATE&fileId=1"'});assert.ok(!value.text.includes('PRIVATE'));assert.ok(value.text.includes('fileId=1'));});
