import test from 'node:test';
import assert from 'node:assert/strict';
import { collectScreenshotResults } from '../../app/src/screenshots/results.mjs';
import { assembleFacts } from '../../app/src/analysis/facts-assembler.mjs';
const task={_has_images:true,comment_id:1,files:[{file_id:1660788,date:'2026-10-16T00:00:00Z'}],stats:{screenshots_total:1,screenshots_downloaded:1}};
const base={communications:[{type:'comment',comment_id:1,date:'2026-10-16T00:00:00Z',screenshots:[{file_id:1660788}]}]};
const run=(shot,turn={})=>collectScreenshotResults({base,tasks:[task],preparationFailures:[],responses:[{comment_id:1,response:{choices:[{message:{content:JSON.stringify({screenshots:[{file_id:0,is_chat_screenshot:true,...shot}],turns:[{file_id:0,speaker:'client',text:'Никто до него не дозвонился',date_label:'16 октября',time:'10:00',attachment:'',...turn}]})}}]}}]});
test('124889: внутренний собеседник не становится клиентом из-за расположения слева',()=>{
  const r=run({dialogue_type:'internal',interlocutor_name:'Гузенко Александр',role_evidence:'Никто до него не дозвонился'});
  const f=assembleFacts(r.output,'test').facts_packet.facts;
  assert.equal(f.some(x=>x.actor==='client'),false);
  assert.match(f.find(x=>x.source==='screenshot_chat').content,/Внутренняя переписка/);
  assert.equal(r.failures.length,0);
});
test('старый ответ без обоснования либо только расположение не подтверждает клиента',()=>{
  for(const shot of [{},{dialogue_type:'unknown'},{dialogue_type:'customer',role_evidence:'слева'}]){
    const r=run(shot);assert.equal(r.output.communications[0].screenshot_turns[0].speaker,'unknown');
    assert.equal(r.failures.length,0);
  }
});
test('клиентский диалог с основанием из видимой речи сохраняется',()=>{
  const r=run({dialogue_type:'customer',role_evidence:'Я у вас заказывал окна'},
    {text:'Я у вас заказывал окна. Сейчас заказал в другом месте',role_evidence:'Я у вас заказывал окна'});
  assert.equal(r.output.communications[0].screenshot_turns[0].speaker,'client');
  assert.equal(r.failures.length,0);
});
