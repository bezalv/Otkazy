import test from 'node:test';import assert from 'node:assert/strict';
import {openStore} from '../src/store.mjs';import {createManualBudget,modelReserve} from '../src/manual-budget.mjs';
const body={model:'openai/gpt-6-sol',messages:[{role:'user',content:'Тест'}],max_tokens:100};
const fetchImpl=async()=>new Response(JSON.stringify({usage:100}),{headers:{'content-type':'application/json'}});
const budget=s=>createManualBudget({store:s,key:'test',id:'leads-test-001',limitRub:100,fetchImpl});
test('Резерв сохраняется до сетевого запроса, известная цена учитывается',async()=>{
 const s=openStore(':memory:');try{const b=budget(s);await b.llm(body,async()=>{const row=s.db.prepare("SELECT value FROM metadata WHERE key='manual_budget:leads-test-001'").get();assert.ok(JSON.parse(row.value).state.outstanding.reserve_rub>0);return {usage:{cost_rub:.2}};});assert.equal(b.snapshot().confirmed_rub,.2);assert.equal(b.snapshot().outstanding,null);}finally{s.close();}
});
test('Повтор после неизвестного результата заблокирован, в том числе после восстановления',async()=>{
 const s=openStore(':memory:');try{const b=budget(s);await assert.rejects(b.llm(body,async()=>{throw Error('timeout');}));await assert.rejects(b.llm(body,()=>assert.fail()));await assert.rejects(budget(s).llm(body,()=>assert.fail()));}finally{s.close();}
});
test('STT с пустым текстом сохраняет резерв без подмены фактической цены',async()=>{
 const s=openStore(':memory:');try{const b=budget(s);const r=await b.audio(Buffer.alloc(6000),'ai-sage/gigaam-v3',async()=>({text:''}));assert.equal(r.text,'');assert.equal(b.snapshot().confirmed_rub,0);assert.ok(b.snapshot().unpriced_reserved_rub>0);await b.llm(body,async()=>({usage:{cost_rub:.1}}));assert.equal(b.snapshot().confirmed_rub,.1);}finally{s.close();}
});
test('Бюджет нельзя переоткрыть с другим лимитом',async()=>{
 const s=openStore(':memory:');try{const b=budget(s);await b.llm(body,async()=>({usage:{cost_rub:.1}}));const other=createManualBudget({store:s,key:'test',id:'leads-test-001',limitRub:50,fetchImpl});await assert.rejects(other.llm(body,()=>assert.fail()));}finally{s.close();}
});
test('Исчерпание лимита останавливает до платного запроса',async()=>{
 const s=openStore(':memory:');let reads=0;try{const b=createManualBudget({store:s,key:'test',id:'leads-test-001',limitRub:5,fetchImpl:async()=>new Response(JSON.stringify({usage:reads++?104:100}))});await assert.rejects(b.llm(body,()=>assert.fail()),/бюджета/);}finally{s.close();}
});
test('Неизвестная цена блокирует продолжение',async()=>{
 const s=openStore(':memory:');try{const b=budget(s);await assert.rejects(b.llm(body,async()=>({choices:[]})),/COST/);await assert.rejects(b.llm(body,()=>assert.fail()));}finally{s.close();}
});
test('Запросы других моделей, инструментов и огромного входа не отправляются',()=>{
 assert.throws(()=>modelReserve({...body,model:'other'}));assert.throws(()=>modelReserve({...body,tools:[{}]}));assert.throws(()=>modelReserve({...body,max_tokens:16001}));assert.throws(()=>modelReserve({...body,messages:[{role:'user',content:'x'.repeat(110000)}]}));
});
test('Параллельный вызов не создаёт второй бюджет',async()=>{
 const s=openStore(':memory:');try{const b=budget(s);let release;const wait=new Promise(r=>release=r);let sent=0;const one=b.llm(body,async()=>{sent++;await wait;return {usage:{cost_rub:.1}};});await new Promise(r=>setTimeout(r,10));await assert.rejects(b.llm(body,()=>{sent++;assert.fail();}));release();await one;assert.equal(sent,1);}finally{s.close();}
});
test('Два экземпляра не могут перезаписать резервы друг друга',async()=>{
 const s=openStore(':memory:');try{const a=budget(s),b=budget(s);await a.llm(body,async()=>({usage:{cost_rub:.1}}));await b.llm(body,async()=>({usage:{cost_rub:.1}}));await assert.rejects(a.llm(body,()=>assert.fail('Нельзя отправлять со старой версией бюджета')),/Резерв не сохранён/);assert.equal(b.snapshot().confirmed_rub,.2);}finally{s.close();}
});
test('Общий счётчик не учитывает повторно уже записанную стоимость',async()=>{
 const s=openStore(':memory:');let usage=100;
 try{const b=createManualBudget({store:s,key:'test',id:'leads-test-001',limitRub:100,fetchImpl:async()=>new Response(JSON.stringify({usage}))});
  await b.llm(body,async()=>{usage=101;return {usage:{cost_rub:1}};});
  assert.equal(b.snapshot().conservative_spent_rub,1);
  await b.audio(Buffer.alloc(6000),'ai-sage/gigaam-v3',async()=>({text:'Тест'}));
  assert.equal(b.snapshot().conservative_spent_rub,1.02);
  usage=110;await b.llm(body,async()=>({usage:{cost_rub:.1}}));
  assert.equal(b.snapshot().conservative_spent_rub,10);
 }finally{s.close();}
});
