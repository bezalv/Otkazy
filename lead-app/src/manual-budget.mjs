import {createPolzaBudgetGuard} from './polza-budget.mjs';

// Один экземпляр на процесс и одна запись на всю ручную проверку.
// Повторный запуск сохраняет исходный baseline и незавершённые резервы.
export function createManualBudget({store,key,id,limitRub,fetchImpl=fetch,signal=new AbortController().signal}){
 if(!/^[a-z0-9-]{8,80}$/.test(id||'')||!Number.isFinite(limitRub)||limitRub<=0||limitRub>100)throw Error('MANUAL_BUDGET_CONFIG');
 const metaKey='manual_budget:'+id;let guard,initializing,expectedRaw=null,revision=0;
 const usage=async()=>{
  const r=await fetchImpl('https://api.polza.ai/api/v1/key',{headers:{authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])});
  if(!r.ok)throw Error('MODEL_USAGE_UNAVAILABLE');const j=await r.json();
  if(typeof j.usage!=='number'||!Number.isFinite(j.usage)||j.usage<0)throw Error('MODEL_USAGE_INVALID');return j.usage;
 };
 const persist=state=>{
  const value=JSON.stringify({revision:revision+1,state});
  const result=expectedRaw===null?store.db.prepare('INSERT OR IGNORE INTO metadata(key,value) VALUES(?,?)').run(metaKey,value)
   :store.db.prepare('UPDATE metadata SET value=? WHERE key=? AND value=?').run(value,metaKey,expectedRaw);
  if(result.changes!==1)throw Error('MODEL_BUDGET_CONFLICT');
  revision++;expectedRaw=value;
 };
 async function get(){
  if(guard)return guard;
  if(initializing)return initializing;
  initializing=(async()=>{
  const raw=store.db.prepare('SELECT value FROM metadata WHERE key=?').get(metaKey)?.value;
  const saved=raw?JSON.parse(raw):null;
  if(saved&&(!Number.isSafeInteger(saved.revision)||saved.revision<1||!saved.state))throw Error('MODEL_BUDGET_STATE');
  expectedRaw=raw??null;revision=saved?.revision??0;
  const state=saved?.state??null,baselineRub=state?.baseline_rub??await usage();
  guard=createPolzaBudgetGuard({baselineRub,limitRub,priorReservedRub:0,getUsage:usage,persistState:persist,signal,state});
  if(!state){const {conservative_spent_rub,...initial}=guard.snapshot();persist(initial);}
  return guard;
  })();try{return await initializing;}catch(error){initializing=null;throw error;}
 }
 return {
  snapshot:()=>guard?.snapshot()??null,
  async llm(body,send){
   const reserveRub=modelReserve(body),g=await get();
   const result=await g.run(reserveRub,send);
   if(!result.settled)throw Error('MODEL_COST_UNCONFIRMED');return result.response;
  },
  async audio(audio,model,send){
   if(model!=='ai-sage/gigaam-v3'||!Buffer.isBuffer(audio)||!audio.length||audio.length>1024*1024)throw Error('MODEL_AUDIO_INVALID');
   // Приватный STT кодирует MP3 CBR 48 kbit/s. Весь размер, включая заголовки,
   // завышает длительность; тариф 0,50 ₽/мин вдвое выше проверенного 0,2496.
   const reserveRub=Math.max(.02,Math.ceil((audio.length/6000+1)/60*.50*100)/100),g=await get();let original;
   const result=await g.runUnpricedAudio(reserveRub,async options=>{
    original=await send(options);if(typeof original?.text!=='string')throw Error('MODEL_AUDIO_RESPONSE');
    return {http_status:200,body:{text:original.text}};
   },{allowEmptyText:true});
   if(!result.settled)throw Error('MODEL_COST_UNCONFIRMED');return original;
  },
 };
}

export function modelReserve(body){
 if(!['openai/gpt-6-sol','anthropic/claude-sonnet-4.6'].includes(body?.model)
  ||body.tools||body.plugins||body.web_search_options||!Number.isSafeInteger(body.max_tokens)||body.max_tokens<1||body.max_tokens>16000)throw Error('MODEL_REQUEST_INVALID');
 let images=0;
 const text=JSON.stringify(body,(key,value)=>{
  if(key==='image_url'){if(!value||typeof value.url!=='string'||!/^data:image\/(png|jpeg|webp);base64,/.test(value.url)||value.url.length>20_000_000)throw Error('MODEL_IMAGE_INVALID');images++;return '[image]';}return value;
 });
 const bytes=Buffer.byteLength(text);if(bytes>100000||images>10||images&&body.model!=='anthropic/claude-sonnet-4.6')throw Error('MODEL_INPUT_LIMIT');
 // С запасом к тарифам проверенных провайдеров, в том числе fallback OpenAI.
 return Math.ceil(((bytes+4096+images*8000)*500+body.max_tokens*2500)/1e6*100)/100;
}
