import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleFacts } from '../../app/src/analysis/facts-assembler.mjs';
import { buildCommunicationAnalytics } from '../../app/src/analysis/communication-analytics.mjs';
import { buildJournal } from '../../app/src/analysis/journal.mjs';
import { detectNoConversation } from '../../app/src/analysis/no-conversation.mjs';
const text='Разговоров актив. Подскажете, по какому поводу вы звоните?';
test('123085: служебная фраза не доказывает контакт с клиентом, включая неполную запись',()=>{
  for(const coverage of [undefined,{status:'unknown_legacy'}]){
    const call={type:'call',activity_id:'1627954',date:'2026-10-14T12:31:45Z',direction:'outgoing',
      duration_seconds:8,transcript_client_text:text,transcript_manager_text:'',transcription_coverage:coverage};
    const input={deal_id:123085,lose_date:'2026-10-22T00:00:00Z',communications:[call]};
    const facts=assembleFacts(input,'test').facts_packet.facts;
    assert.equal(facts.some(f=>f.actor==='client'),false);
    const analytics=buildCommunicationAnalytics(buildJournal(input));
    assert.equal(analytics.comm_analytics.last_contact,null);
    assert.equal(analytics.comm_analytics.calls_total,1);
  }
});
test('системное вступление не скрывает короткий живой отказ',()=>{
  for(const refusal of ['Не нужно','Не надо','Я купил','Уже заказал','Я передумал','Нет денег','Дорого']){
    for (const prefix of ['',text+' ','Я голосовой помощник. ']) {
      assert.equal(detectNoConversation(prefix+refusal,'',10,false),null,refusal);
      assert.equal(detectNoConversation('',prefix+refusal,10,true),null,refusal);
    }
  }
  assert.equal(detectNoConversation('Я в Красноярске купил окна','',36,false),null);
});
