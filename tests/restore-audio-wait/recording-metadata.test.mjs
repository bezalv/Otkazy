import test from 'node:test';
import assert from 'node:assert/strict';
import {readRecentRecordingNames} from '../../app/src/calls/recording-metadata.mjs';
import {awHasAudio} from '../../app/src/audio-wait/index.mjs';
const nowMs=Date.parse('2026-12-08T05:00:00Z'),loseDate='2026-12-08T04:30:00Z';
const call={ID:'1',PROVIDER_ID:'VOXIMPLANT_CALL',COMPLETED:'Y',CREATED:'2026-12-08T04:00:00Z',START_TIME:'2026-12-08T04:00:00Z',END_TIME:'2026-12-08T04:01:00Z',FILES:[{id:7,url:'https://example.test/record'}]};
const dummy=Buffer.from('1:234:567:890').toString('base64')+'_dummy.mp3';
test('ID файла обогащается именем; один файл читается один раз, исходный снимок не изменён',async()=>{
 let reads=0;const calls=await readRecentRecordingNames([call,{...call,ID:'2'}],{loseDate,nowMs,resolveFile:async id=>{reads++;assert.equal(id,7);return {result:{ID:'7',NAME:dummy}};}});
 assert.equal(reads,1);assert.equal(call.FILES[0].name,undefined);assert.equal(awHasAudio(calls[0]),false);
});
test('новая версия файла заменяет имя заглушки; чужой файл и ошибка чтения не объявляются готовностью',async()=>{
 const marked={...call,FILES:[{...call.FILES[0],name:dummy}]};
 const next=await readRecentRecordingNames([marked],{loseDate,nowMs,resolveFile:async()=>({result:{ID:7,NAME:'record.mp3'}})});
 assert.equal(awHasAudio(next[0]),true);
 for(const resolveFile of [async()=>({result:{ID:8,NAME:'record.mp3'}}),async()=>{throw Error('offline');}])await assert.rejects(readRecentRecordingNames([call],{loseDate,nowMs,resolveFile}));
});
test('старые и незавершённые звонки не создают дополнительных запросов',async()=>{
 const calls=[{...call,COMPLETED:'N'},{...call,CREATED:'2026-11-01T04:00:00Z',START_TIME:'2026-11-01T04:00:00Z',END_TIME:'2026-11-01T04:01:00Z'}];
 await readRecentRecordingNames(calls,{loseDate,nowMs,resolveFile:async()=>{assert.fail('unexpected read');}});
});
