import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {timingSafeEqual} from 'node:crypto';
import {resolve} from 'node:path';
import {createLeadClient,currentTransition} from './bitrix.mjs';
import {openStore} from './store.mjs';
import {createWorker} from './worker.mjs';

export function createHandler({store,bitrix,worker,operatorToken,paidEnabled=false}){
 const authorized=req=>{
  const actual=Buffer.from(req.headers.authorization||''),expected=Buffer.from(`Bearer ${operatorToken}`);
  return operatorToken?.length>=32&&actual.length===expected.length&&timingSafeEqual(actual,expected);
 };
 const json=(res,status,body)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(body));};
 return async(req,res)=>{
  res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'self' https://*.bitrix24.ru https://*.bitrix24.tech; base-uri 'none'; form-action 'none'");
  const path=new URL(req.url,'http://localhost').pathname;
  try{
   if(req.method==='GET'&&path==='/health')return json(res,200,{ok:true,application:'otkazy-leads',mode:'setup',automatic:false,notifications:false,crm_writes:false});
   if(req.method==='GET'&&path==='/api/status')return json(res,200,{mode:'setup',automatic:false,notifications:false,recipient:65,crm_writes:false,
    paid_analysis:paidEnabled,worker_busy:worker.busy,counts:store.counts(),stats:store.stats(),policy_version:'leads-v1-20261209'});
   if(req.method==='GET'&&path==='/api/jobs'){
    let page;try{page=store.page(new URL(req.url,'http://localhost').searchParams.get('cursor'));}catch{return json(res,400,{error:'Некорректная страница'});}
    return json(res,200,{...page,items:page.items.map(j=>({...j,lease:undefined,result:JSON.parse(j.result_json||'null'),result_json:undefined}))});
   }
   const detail=/^\/api\/jobs\/([a-f0-9-]{36})$/.exec(path);
   if(req.method==='GET'&&detail){const job=store.job(detail[1]);return json(res,job?200:404,job?{job:{...job,lease:undefined,result_json:undefined,result:JSON.parse(job.result_json||'null')},artifacts:store.artifacts(job.id).map(a=>({...a,payload:JSON.parse(a.payload)}))}:{error:'Не найдено'});}
   const retry=/^\/api\/jobs\/([a-f0-9-]{36})\/retry$/.exec(path);
   if(req.method==='POST'&&retry){
    if(!authorized(req))return json(res,401,{error:'Нужен доступ оператора'});
    try{return json(res,202,store.retry(retry[1]));}catch{return json(res,409,{error:'Нельзя повторить автоматически: требуется сверка сохранённых попыток'});}
   }
   if(req.method==='POST'&&path==='/api/jobs'){
    if(!authorized(req))return json(res,401,{error:'Нужен доступ оператора'});
    let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>8192)return json(res,413,{error:'Слишком большой запрос'});}
    let body;try{body=JSON.parse(raw);}catch{return json(res,400,{error:'Некорректный JSON'});}
    if(!Array.isArray(body.leadIds)||body.leadIds.length<1||body.leadIds.length>20||!['collect','analyze'].includes(body.mode)
      ||body.leadIds.some(x=>!Number.isSafeInteger(x)||x<=0))return json(res,400,{error:'Нужны 1–20 номеров лидов и режим collect/analyze'});
    if(body.mode==='analyze'&&!paidEnabled)return json(res,409,{error:'Анализ моделей ещё не включён'});
    const results=[];
    for(const id of [...new Set(body.leadIds)]){
     try{results.push({leadId:id,...store.enqueue(await currentTransition(bitrix,id),body.mode)});}
     catch{results.push({leadId:id,error:'Не удалось подтвердить текущий переход в отказ'});}
    }
    return json(res,202,{results:results.map(x=>({...x,job:x.job?{id:x.job.id,status:x.job.status}:undefined}))});
   }
   if(req.method==='GET'&&['/','/app.js','/style.css'].includes(path)){
    const file=path==='/'?'index.html':path.slice(1),body=await readFile(new URL(`../public/${file}`,import.meta.url));
    res.writeHead(200,{'content-type':file.endsWith('.html')?'text/html; charset=utf-8':file.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8'});return res.end(body);
   }
   return json(res,404,{error:'Не найдено'});
  }catch{if(!res.headersSent)json(res,500,{error:'Ошибка обработки запроса'});else res.end();}
 };
}
export async function start(env=process.env){
 if(env.AUTO_PROCESSING==='true'||env.NOTIFICATIONS_ENABLED==='true'||env.CRM_WRITES_ENABLED==='true')throw Error('Первый релиз допускает только режим настройки');
 if(!env.BITRIX_REST_BASE||!env.OPERATOR_TOKEN||env.OPERATOR_TOKEN.length<32)throw Error('Не настроен доступ приложения');
 const dbPath=env.VIBE_DB_PATH??resolve(env.VIBE_DATA_DIR??'/data','app.db');
 if(!dbPath)throw Error('Путь базы не задан');
 const store=openStore(dbPath),bitrix=createLeadClient({baseUrl:env.BITRIX_REST_BASE});
 const paidEnabled=env.PAID_ANALYSIS_ENABLED==='true';
 const worker=createWorker({store,bitrix,polzaKey:env.POLZA_API_KEY,paidEnabled,budgetId:env.MANUAL_BUDGET_ID,budgetLimitRub:Number(env.MANUAL_BUDGET_RUB)});
 const server=createServer(createHandler({store,bitrix,worker,operatorToken:env.OPERATOR_TOKEN,paidEnabled}));
 server.requestTimeout=120000;server.headersTimeout=20000;
 await new Promise((ok,fail)=>{server.once('error',fail);server.listen(Number(env.PORT||3000),'0.0.0.0',ok);});
 const timer=setInterval(()=>worker.tick().catch(()=>store.event(null,'worker_tick_failed')),1500);
 const stop=async()=>{clearInterval(timer);worker.close();server.close();const until=Date.now()+25000;while(worker.busy&&Date.now()<until)await new Promise(r=>setTimeout(r,100));if(!worker.busy)store.close();process.exit(0);};
 process.once('SIGTERM',stop);process.once('SIGINT',stop);
 console.log(JSON.stringify({event:'started',application:'otkazy-leads',mode:'setup'}));
 return {server,store,worker};
}
if(process.argv[1]&&resolve(process.argv[1])===resolve(import.meta.filename))start().catch(()=>{console.error('Приложение не запущено: проверьте настройки');process.exitCode=1;});
