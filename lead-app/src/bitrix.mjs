import { createBitrixClient } from '../core/bitrix-client.mjs';
import { createBitrixLimiter } from '../core/bitrix-limiter.mjs';

const METHODS = new Set(['crm.lead.get','crm.lead.list','crm.lead.fields','crm.lead.userfield.list',
 'crm.stagehistory.list','crm.status.list','crm.activity.list','crm.activity.binding.list',
 'crm.timeline.comment.list','tasks.task.list','imopenlines.crm.chat.get','imopenlines.session.history.get',
 'imopenlines.v2.Session.list','disk.file.get','disk.attachedObject.get','voximplant.statistic.get','user.get']);
const mapKey = key => key.replace('STAGE_SEMANTIC_ID','STATUS_SEMANTIC_ID').replace('STAGE_ID','STATUS_ID');
export function createLeadClient(options) {
 const transport=options.transport || createBitrixClient({...options,limiter:options.limiter||createBitrixLimiter({intervalMs:1000})});
 return Object.freeze({async request(method,body={},options={}){
  if(!METHODS.has(method))throw Error('Метод запрещён: приложение читает только материалы лидов');
  if(method==='crm.stagehistory.list' && body.entityTypeId!==1)throw Error('История другой сущности запрещена');
  if(method==='crm.activity.list' && body.filter?.OWNER_TYPE_ID!==1)throw Error('Сбор дел другой сущности запрещён');
  if(method==='crm.timeline.comment.list' && body.filter?.ENTITY_TYPE!=='lead')throw Error('Комментарии другой сущности запрещены');
  if(method==='imopenlines.crm.chat.get' && body.CRM_ENTITY_TYPE!=='lead')throw Error('Чаты другой сущности запрещены');
  let input=structuredClone(body);
  if(method==='crm.stagehistory.list'){
   if(input.select)input.select=input.select.filter(x=>x!=='CATEGORY_ID').map(mapKey);
   if(input.filter)input.filter=Object.fromEntries(Object.entries(input.filter).map(([k,v])=>[mapKey(k),v]));
  }
  const response=await transport.request(method,input,options);
  // Внутренний контракт проверенного движка сохранён: STAGE_ID и deal_id —
  // исторические имена полей; все сетевые запросы относятся строго к LEAD.
  if(method==='crm.lead.get' && response.result && !Array.isArray(response.result))
   response.result={...response.result,STAGE_ID:response.result.STATUS_ID,LEAD_ID:null};
  if(method==='crm.stagehistory.list'){
   const items=Array.isArray(response.result)?response.result:response.result?.items;
   if(!Array.isArray(items))throw Error('Некорректная история лида');
   const rows=items.map(x=>({...x,STAGE_ID:x.STATUS_ID,STAGE_SEMANTIC_ID:x.STATUS_SEMANTIC_ID}));
   response.result=Array.isArray(response.result)?rows:{...response.result,items:rows};
  }
  return response;
 }});
}

export async function readPages(client,method,body,itemsOf=x=>x,{maxPages=100}={}){
 const out=[],seen=new Set();let start=0;
 for(let page=0;page<maxPages;page++){
  if(seen.has(start))throw Error('Повтор страницы');seen.add(start);
  const r=await client.request(method,{...body,start}),items=itemsOf(r.result);
  if(!Array.isArray(items))throw Error('Некорректная страница');out.push(...items);
  if(r.next==null||r.next===false){if(r.total!=null && Number(r.total)!==out.length)throw Error('Неполная выгрузка');return out;}
  if(!items.length||!Number.isSafeInteger(Number(r.next))||Number(r.next)<=start)throw Error('Некорректное продолжение');
  start=Number(r.next);
 }
 throw Error('Превышен предел страниц; выборка не считается полной');
}

export async function currentTransition(client,leadId){
 const id=Number(leadId);if(!Number.isSafeInteger(id)||id<=0)throw Error('Некорректный номер лида');
 const lead=(await client.request('crm.lead.get',{id})).result;
 if(Number(lead?.ID)!==id||lead.STATUS_ID!=='JUNK')throw Error('Лид сейчас не находится в отказе');
 const events=await readPages(client,'crm.stagehistory.list',{entityTypeId:1,filter:{OWNER_ID:id},order:{CREATED_TIME:'DESC'},select:['ID','STAGE_ID','CREATED_TIME']},r=>r.items??r);
 const latest=events[0];
 if(!latest||latest.STAGE_ID!=='JUNK'||!Number.isFinite(Date.parse(latest.CREATED_TIME))||!/^[1-9]\d*$/.test(String(latest.ID)))throw Error('Переход лида не подтверждён');
 if(events[1] && Date.parse(events[1].CREATED_TIME)>=Date.parse(latest.CREATED_TIME))throw Error('Порядок переходов неоднозначен');
 return {leadId:id,historyId:String(latest.ID),loseDate:new Date(latest.CREATED_TIME).toISOString(),title:lead.TITLE,reasonId:lead.UF_CRM_1743476995176};
}
