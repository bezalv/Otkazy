import {readFile} from 'node:fs/promises';
import {collectDeal} from '../core/collect/index.mjs';
import {processDeal} from '../core/process-deal.mjs';
import {createRoleSessionContext} from '../core/worker/role-session-context.mjs';
import {startSttService} from '../core/stt/child.mjs';
import {createSttClient} from '../core/stt-client.mjs';
import {downloadFile} from '../core/media/download.mjs';
import {currentTransition} from './bitrix.mjs';
import {createManualBudget} from './manual-budget.mjs';

export function processingError(result){
 if(result.collection?._sources?.openlines?.reason==='latest_session_link_unverified')return 'Не подтверждена связь последней сессии переписки с этим лидом и датой отказа. Материалы сохранены для проверки.';
 return result.analysis?.pipeline_error||result.pipelineGate?.pipeline_error||result.pipelineGate?.reason||result.collection?._error||null;
}

export function createWorker({store,bitrix,polzaKey,paidEnabled=false,budgetId,budgetLimitRub,maxModelRequests=500,fetchImpl=fetch,processLead=processDeal}){
 let busy=false,closing=false;
 const budget=paidEnabled?createManualBudget({store,key:polzaKey,id:budgetId,limitRub:budgetLimitRub,fetchImpl}):null;
 return {
  get busy(){return busy;},
  close(){closing=true;},
  async tick(){
   if(busy||closing||budget?.snapshot()?.blocked)return;const job=store.claim();if(!job)return;busy=true;let stt,phase='transition';
   try{
    const current=await currentTransition(bitrix,job.lead_id);
    if(current.historyId!==job.history_id||current.loseDate!==job.lose_date){store.finish(job,'obsolete',{reason:'Лид повторно изменил стадию'});return;}
    const context=createRoleSessionContext({client:bitrix,dealId:String(job.lead_id),transitionId:job.history_id,
     cutoff:job.lose_date,from:new Date(Date.parse(job.lose_date)-365*86400000).toISOString()});
    const common={dealId:job.lead_id,silent:true,expectedLoseDate:job.lose_date,expectedHistoryId:job.history_id,
     requireCurrentHistory:true,verifyLatestSession:context.verify,roleSessionContext:context};
    if(job.mode==='collect'){
     phase='collection';
     const collection=await collectDeal({...common,client:bitrix});
     store.artifact(job,'raw_collection',collection);
     const counts=Object.fromEntries(Object.entries(collection.raw||{}).map(([k,v])=>[k,Array.isArray(v)?v.length:0]));
     const error=collection._sources?.openlines?.reason==='latest_session_link_unverified'
      ? 'Не подтверждена связь последней сессии переписки с этим лидом и датой отказа. Материалы сохранены для проверки.' : collection._error||null;
     store.finish(job,collection._status==='pending_normalization'?'collected':'blocked',{
      lead_id:job.lead_id,title:collection.deal_data?.title,reason:collection.deal_data?.lose_reason,
      sources:collection._sources,counts,collection_status:collection._status,verdict:null},error);return;
    }
    if(!paidEnabled||!polzaKey)throw Error('MODEL_DISABLED');
    let requests=0;
    const llm={async complete(body){return budget.llm(body,async({signal})=>{
     store.check(job);if(++requests>maxModelRequests)throw Error('MODEL_REQUEST_LIMIT');
     const id=store.attempt(job,'llm',body.model);
     try{
      const response=await fetchImpl('https://api.polza.ai/api/v1/chat/completions',{method:'POST',headers:{authorization:`Bearer ${polzaKey}`,'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.any([signal,AbortSignal.timeout(180000)]),redirect:'error'});
      let data;try{data=await response.json();}catch{}
      if(data)store.artifact(job,'model_response',{attempt_id:id,response:data});
      store.settle(id,response.ok?'received':'http_error',{http:response.status,usage:data?.usage,cost:data?.cost});
      if(!response.ok)throw Error('MODEL_HTTP_'+response.status);if(!data)throw Error('MODEL_RESPONSE_INVALID');return data;
     }catch(e){store.settle(id,'unknown');throw e;}
    });}};
    // Сервис STT использует тот же выбранный GigaAM. Автоматических повторов
    // задания после ошибки нет; исходы попыток сохраняются до завершения.
    phase='stt_start';
    stt=await startSttService({polzaKey,signal:new AbortController().signal,budgetTransport:async({audio,model,signal})=>budget.audio(audio,model,async({signal:budgetSignal})=>{
     store.check(job);if(++requests>maxModelRequests)throw Error('MODEL_REQUEST_LIMIT');
     const id=store.attempt(job,'stt',model);
     try{
      const form=new FormData();form.append('file',new Blob([audio],{type:'audio/mpeg'}),'channel.mp3');form.append('model',model);form.append('language','ru');
      const r=await fetchImpl('https://api.polza.ai/api/v1/audio/transcriptions',{method:'POST',headers:{authorization:`Bearer ${polzaKey}`},body:form,signal:AbortSignal.any([signal,budgetSignal]),redirect:'error'});
      const result=await r.json();store.artifact(job,'stt_response',{attempt_id:id,response:result});store.settle(id,r.ok?'received':'http_error',{http:r.status,usage:result.usage,cost:result.cost});
      if(!r.ok)throw Error('MODEL_HTTP_'+r.status);return result;
     }catch(error){store.settle(id,'unknown');throw error;}
    })});
    const transcribe=createSttClient({bitrix,sttUrl:stt.address,sttKey:stt.key,tempRoot:stt.tempRoot});
    const prompts=await Promise.all(['judge','writer'].map(p=>readFile(new URL(`../prompts/${p}.md`,import.meta.url),'utf8')));
    phase='analysis';
    const result=await processLead({...common,bitrix,llm,resolveFile:id=>bitrix.request('disk.file.get',{id}),downloadFile,transcribe,
     judgeSystemPrompt:prompts[0],writerSystemPrompt:prompts[1],audioWaitEnabledAt:'2026-01-01T00:00:00.000Z',
     savedAudioWait:JSON.parse(job.result_json||'null')?.audio_wait?.queue??null,
     semanticChatRoles:true,verifyFallbackSession:context.verify,roleSessionContext:context,repairProofErrors:true,
     prejudgeCheckLease:async()=>store.check(job),
     prejudgeCheckpoint:async({artifact})=>store.artifact(job,artifact.type,artifact.payload,artifact.key),
    });
    store.artifact(job,'analysis_result',result);
    const verdict=result.analysis?.multi_agent_analysis;
    store.finish(job,result.status==='processed'?'done':result.status==='obsolete_transition'?'obsolete':result.status==='waiting'?'waiting':'blocked',{
     lead_id:job.lead_id,title:result.collection?.deal_data?.title,reason:result.collection?.deal_data?.lose_reason,
     verdict:verdict?.verdict??result.analysis?.classification?.closure_correctness??null,analysis:result.analysis,
     technical_case:verdict?.technical_case===true,processing_status:result.status,pipeline_gate:result.pipelineGate,
     audio_wait:result.audioWait,model_requests:requests},processingError(result));
   }catch(error){
    const code=/^(MODEL_[A-Z_0-9]+)$/.test(error.message)?error.message:'PROCESSING_ERROR';
    const message=String(error.message||'').replaceAll(polzaKey||'__no_key__','[скрыто]').slice(0,1000);
    store.event(job.id,'error',{code,type:error.name,phase,message});store.finish(job,'needs_review',{lead_id:job.lead_id,verdict:null,phase},code);
   }finally{if(budget?.snapshot())store.event(job.id,'budget',budget.snapshot());if(stt)await stt.close().catch(()=>{});busy=false;}
  },
 };
}
