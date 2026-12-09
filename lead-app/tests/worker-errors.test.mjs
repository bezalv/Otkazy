import test from 'node:test';import assert from 'node:assert/strict';
import {processingError} from '../src/worker.mjs';
test('Причина блокировки распознавания сохраняется в задании',()=>{
 assert.equal(processingError({pipelineGate:{block:true,kind:'recognition',pipeline_error:'Распознавание: provider_error'}}),'Распознавание: provider_error');
});
test('Связь исторической переписки не маскируется под ожидание вердикта',()=>{
 assert.match(processingError({collection:{_sources:{openlines:{reason:'latest_session_link_unverified'}}}}),/Не подтверждена связь/);
 assert.equal(processingError({collection:{_error:'Источник calls прочитан не полностью'}}),'Источник calls прочитан не полностью');
 assert.equal(processingError({status:'processed'}),null);
});
