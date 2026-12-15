import test from 'node:test';
import assert from 'node:assert/strict';
import { isUnattributedReaction,trustNeutralReaction,isTrustedUnattributedReaction } from '../../app/src/analysis/chat-role-trust.mjs';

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
