import test from 'node:test';
import assert from 'node:assert/strict';
import {readRecentRecordingNames} from '../../app/src/calls/recording-metadata.mjs';
import {awAssess,awHasAudio} from '../../app/src/audio-wait/index.mjs';
import {prepareRawCollectionArtifact} from '../../app/src/persistence/prejudge.mjs';
import {normalizeCommunications} from '../../app/src/collect/normalize.mjs';
import {transcribeCalls} from '../../app/src/calls/index.mjs';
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
test('старые ссылки без ID записи и незавершённые звонки не создают дополнительных запросов',async()=>{
 const calls=[{...call,COMPLETED:'N'},{...call,CREATED:'2026-11-01T04:00:00Z',START_TIME:'2026-11-01T04:00:00Z',END_TIME:'2026-11-01T04:01:00Z'}];
 await readRecentRecordingNames(calls,{loseDate,nowMs,resolveFile:async()=>{assert.fail('unexpected read');}});
});
const old={...call,CREATED:'2025-12-22T11:03:49Z',START_TIME:'2025-12-22T11:03:49Z',END_TIME:'2025-12-22T11:04:48Z',
 FILES:[{id:7,urlDownload:'https://example.test/record?fileId=7'}]};
test('старая заглушка MANGO остаётся событием без содержания, не ждём файл и не отправляем его в STT',async()=>{
 const other={...old,ID:'2',FILES:[...old.FILES,{id:8,url:'https://example.test/record?fileId=8'}]};
 const reads=[];
 const calls=await readRecentRecordingNames([old,other],{loseDate,nowMs,resolveFile:async id=>{
   reads.push(id); return {result:{ID:id,NAME:id===7?dummy:'record.mp3'}};
 }});
 assert.deepEqual(reads,[7,8]);
 assert.equal(awAssess(calls,loseDate,'2026-01-01T00:00:00Z',null,nowMs).state,'ready');
 const collection={_status:'pending_normalization',deal_id:1,deal_data:{deal_id:1,lose_date:loseDate},
   _sources:Object.fromEntries(['calls','openlines','comments','tasks'].map(key=>[key,{complete:true}])),
   raw:{calls,comments:[],tasks:[],chats:[],sessions:[]}};
 const {payload}=prepareRawCollectionArtifact(collection);
 assert.equal(payload.calls[0].recording_placeholder,true);
 assert.equal(payload.calls[0].has_recording,false);
 assert.equal(payload.calls[1].has_recording,true);
 const {deal_data}=await normalizeCommunications({collection});
 const requested=[];
 const result=await transcribeCalls({dealData:deal_data,transcribe:async req=>{
   requested.push(req.file_id);return {success:true,formatted_dialog:'Клиент: Уточните цену',client_text:'Уточните цену'};
 }});
 assert.deepEqual(requested,['8']);
 assert.equal(result.communications.length,2);
 assert.equal(result.communications[0]._needs_transcription,false);
 assert.equal(result.communications[0].transcript,undefined);
 assert.deepEqual(result.transcription_errors,[]);
});
test('при недоступном Диске или несовпавшем ID старый файл не исключается по чужим метаданным',async()=>{
 for(const resolveFile of [async()=>({result:{ID:8,NAME:dummy}}),async()=>{throw Error('offline');}]){
   const [kept]=await readRecentRecordingNames([old],{loseDate,nowMs,resolveFile});
   assert.equal(awHasAudio(kept),true);
 }
});
