import test from 'node:test';
import assert from 'node:assert/strict';
import { isUnattributedReaction,trustNeutralReaction,isTrustedUnattributedReaction,isBackgroundReply } from '../../app/src/analysis/chat-role-trust.mjs';
import { pgDecide } from '../../app/src/rules/pipeline-gate.mjs';

test('приветствие и обмен о размерах остаются без автора, одиночное согласие не пропускается',()=>{
  const row=(text,i)=>({text,timestamp:1000*i,item:{text,role:'unknown',direction:'unknown',type:'chat',connector_id:'wz_test',
    _wazzup_author_ambiguous:true,inference_session_id:'42'}});
  const group=['Зд','Здравствуйте','Этот вариант отличный, не такая сетка получается','Да','[файл]',
    'В таком исполнении? 2400 высоты?','по высоте уточняю'].map(row);
  group[4].item.non_audio_attachment_only=true;
  group[6].observed='manager';
  const sources=Object.fromEntries(['calls','openlines','comments','tasks'].map(k=>[k,{complete:true}]));
  for(const i of [0,1,3,5]){
    assert.equal(isBackgroundReply(group,i),true);
    const accepted=trustNeutralReaction({...group[i].item,_unattributed_reaction:true,_background_reply:true});
    const gate=event=>pgDecide({sources,communications:[event],allowNonmaterialUnknown:true}).block;
    assert.equal(gate(accepted),false);assert.equal(gate(structuredClone(accepted)),true);
  }
  for(const change of [
    rows=>rows[2].text='Согласны с ценой?',
    rows=>rows[2].text='Вариант отличный, отменяйте заказ',
    rows=>rows[4].item.non_audio_attachment_only=false,
    rows=>rows[5].text='Отказываемся?',
    rows=>rows[6].item.inference_session_id='7',
    rows=>rows[6].observed=null,
    rows=>rows[3].item._has_audio=true,
    rows=>rows[3].simultaneous='m003',
  ]){
    const other=structuredClone(group);change(other);assert.equal(isBackgroundReply(other,3),false);
  }
  assert.equal(isBackgroundReply([row('Да',0)],0),false);
});

test('отдельное Ок после сообщения о получении оплаты не считается согласием клиента',()=>{
  const event={type:'chat',text:'Ок.',role:'unknown',direction:'unknown',inference_session_id:'8',date:'2026-01-26T10:01:00Z'};
  const manager={role:'Менеджер',direction:'outgoing',inference_session_id:'8',date:'2026-01-26T10:00:00Z',
    text:'Виктор, доброе утро!\nДенежные средства поступили, запускаю заказ в работу.'};
  assert.ok(isUnattributedReaction(event,manager));
  const safe=trustNeutralReaction({...event,_unattributed_reaction:true});
  assert.ok(isTrustedUnattributedReaction(safe));
  assert.ok(!isTrustedUnattributedReaction({...safe}));
  for(const change of [{text:'Согласны с ценой?'},{text:'Оплата не поступила, запускаю заказ в работу.'},
    {role:'unknown'},{inference_session_id:'9'},{date:event.date},{_has_files:true}])
    assert.equal(isUnattributedReaction(event,{...manager,...change}),false);
  assert.equal(isUnattributedReaction({...event,text:'Ок, но дорого'},manager),false);
});
