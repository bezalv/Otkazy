import test from 'node:test';
import assert from 'node:assert/strict';
import { contactContinuation } from '../../app/src/collect/contact-continuation.mjs';

function example() {
  const from='2026-12-11T10:01:00Z', at='2026-12-11T10:16:00Z', cutoff='2026-12-11T10:19:49Z';
  const history=(sessionId,date)=>({sessionId,chatId:10,chat:{10:{entityId:'opaque|47|user|line'}},
    message:{17:{id:17,senderid:5,date,text:'Сообщение'}},users:{5:{connector:true}},files:{}});
  const deal={ID:42,CONTACT_ID:9,STAGE_ID:'C23:LOSE'};
  const chats=[{CHAT_ID:10,CONNECTOR_ID:'opaque',CONNECTOR_TITLE:'MAX Wappi'}];
  const latest=history(4,at);
  const responses={
    'imopenlines.v2.Session.list':{result:{hasNextPage:false,sessions:[
      {id:4,chatId:10,configId:47,dateCreate:at,crmEntityType:'contact',crmEntityId:9}]}},
    'crm.deal.list':{total:1,result:[deal]},
    'crm.activity.list':{total:1,result:[{OWNER_TYPE_ID:3,OWNER_ID:9,ASSOCIATED_ENTITY_ID:4,CREATED:at}]},
    'imopenlines.crm.chat.get':{result:chats},
    'imopenlines.session.history.get':{result:structuredClone(latest)},
    'crm.deal.get':{result:deal},
    'crm.stagehistory.list':{result:{items:[{ID:55,STAGE_ID:'C23:LOSE',CREATED_TIME:cutoff}]}},
  };
  const client={async request(method){assert.ok(responses[method]);return responses[method];}};
  return {client,deal,chats,earlier:[history(3,from)],latest,cutoff,transitionId:'55',responses};
}

test('Wappi на контакте подтверждается только при согласованной цепочке до отказа',async()=>{
  assert.equal(await contactContinuation(example()),true);
  for (const change of [
    x=>x.responses['crm.deal.list'].total=2,
    x=>x.responses['crm.activity.list'].result[0].OWNER_ID=777,
    x=>x.responses['imopenlines.v2.Session.list'].result.sessions[0].crmEntityType='deal',
    x=>x.responses['imopenlines.session.history.get'].result.message[17].text='Другая реплика',
    x=>x.responses['crm.stagehistory.list'].result.items[0].ID=56,
    x=>x.earlier[0].message[17].date='2026-11-10T00:00:00Z',
    x=>x.earlier[0].message[17].senderid=99,
    x=>x.earlier[0].chat[10].entityId='opaque|47|other|line',
    x=>x.latest.message[17].date=x.cutoff,
    x=>x.chats[0].CONNECTOR_TITLE='другой',
  ]) {
    const input=example();change(input);
    assert.equal(await contactContinuation(input),false,change.toString());
  }
});
