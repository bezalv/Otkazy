import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeCommunications} from '../../app/src/collect/normalize.mjs';

test('отключённый сотрудник остаётся автором старых сообщений Wappi и Wazzup',async()=>{
 for(const [code,title] of [['wz_test','Wazzup'],['opaque','Wappi WhatsApp']]){
  for(const active of [true,false,undefined]){
   const collection={_status:'pending_normalization',deal_id:42,silent:true,deal_data:{lose_date:'2026-12-01T00:00:00Z'},_sources:Object.fromEntries(['calls','openlines','comments','tasks'].map(x=>[x,{complete:true}])),raw:{calls:[],comments:[],tasks:[],chats:[{CHAT_ID:12,CONNECTOR_ID:code,CONNECTOR_TITLE:title}],sessions:[{session_id:34,history:{chatId:12,sessionId:34,chat:{12:{entityId:`${code}|9|client|user`}},files:{},users:{7:{active,connector:false,extranet:false,externalAuthId:'socservices',name:'Сотрудник'}},message:{50:{id:50,senderid:7,date:'2026-11-01T00:00:00Z',text:'Отправляю расчёт'}}}}]}};
   const result=await normalizeCommunications({collection});
   assert.equal(result.deal_data.communications[0].role,active===undefined?'unknown':'Менеджер');
  }
 }
});
