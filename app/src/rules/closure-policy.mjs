import { detectNoConversation } from '../analysis/no-conversation.mjs';
import { partialCallObservations } from '../analysis/partial-call.mjs';

export const CLOSURE_POLICY_VERSION = 'v3.0-20261208';
// ID сверены с crm.deal.userfield.list 08.12.2026.
const FACTORY = {'3113':'Не производим','3123':'Отказано заводом'};
export function factoryReason(deal) {
  return FACTORY[String(deal?.lose_reason_id)] || Object.values(FACTORY).find(
    value => value.toLowerCase() === String(deal?.lose_reason || '').trim().toLowerCase()) || null;
}
const millis = value => value ? Date.parse(value) : NaN;
const DAY = 86400000;

// Считаем именно последний непрерванный период попыток. Любой подтверждённый
// ответ клиента сбрасывает оба основания. Неизвестный разговор/автор также
// прерывает доказанную цепочку, но не объявляется успешным контактом.
export function closureContactMetrics(communications, facts, cutoffAt) {
  const cutoff=millis(cutoffAt), events=[], seen=new Set();
  let undated=false;
  for (const c of communications || []) {
    if(c.type!=='call' || c._historical_plan_only || (c.provider && c.provider!=='VOXIMPLANT_CALL' && !c._transcribed))continue;
    const ts=millis(c.date), key=c.activity_id == null ? null : String(c.activity_id);
    if(key && seen.has(key))continue;if(key)seen.add(key);
    if(!Number.isFinite(ts)){undated=true;continue;}if(ts>=cutoff)continue;
    const duration=Number.isFinite(c.duration_seconds) ? c.duration_seconds
      : (millis(c.duration_end)-millis(c.duration_start))/1000;
    const mono=c._transcript_mode==='mono' || /(^|\n)\s*Говорящий\s*:/.test(c.transcript || '');
    const partial=['incomplete','unknown_legacy'].includes(c.transcription_coverage?.status);
    const noTalk=!partial && detectNoConversation(c.transcript_client_text,c.transcript_manager_text,duration,mono);
    const client=String(c.transcript_client_text || '').trim();
    const observed=partial ? partialCallObservations(c,mono).status==='observed_client'
      : !noTalk && !!(client || (mono && c.transcript));
    // Короткая запись без текста ещё не доказывает недозвон.
    const missed=c._recording_wait_exempt_reason==='missed_call';
    // В правиле учитываются исходящие попытки и успешные звонки обоих
    // направлений. Известный входящий недозвон не увеличивает и не сбрасывает счётчик.
    if(missed && c.direction==='incoming')continue;
    let kind=observed ? 'contact' : (noTalk || missed) && c.direction==='outgoing' ? 'miss' : 'unknown';
    events.push({ts,kind,id:key});
  }
  for(const f of facts || []) {
    if(!['chat','chat_voice_transcript','screenshot_chat'].includes(f.source)
      || f.dialogue_type==='internal' || f.unknown_author_reaction || f.unknown_role_nonmaterial)continue;
    if(!String(f.content || '').trim())continue;
    // Скриншот не является полной историей: исходящее на нём не доказывает
    // отсутствие последующего ответа. Ответ клиента всё равно сбрасывает счётчик.
    if(f.source==='screenshot_chat' && f.actor==='manager')continue;
    const ts=millis(f.ts);if(!Number.isFinite(ts)){undated=true;continue;}if(ts>=cutoff)continue;
    events.push({ts,kind:f.actor==='client' ? 'contact' : f.actor==='manager' ? 'message' : 'unknown',id:f.fact_id});
  }
  // При равном времени ответ/неопределённость важнее исходящей попытки.
  const priority={miss:0,message:1,contact:2,unknown:3};
  events.sort((a,b)=>a.ts-b.ts || priority[a.kind]-priority[b.kind]);
  let misses=[], message=null, lastContact=null, lastUnknown=null;
  for(const e of events) {
    if(e.kind==='contact' || e.kind==='unknown') {
      misses=[];message=null;
      if(e.kind==='contact')lastContact=e.ts;else lastUnknown=e.ts;
    }else if(e.kind==='miss')misses.push(e);
    else if(message===null)message=e;
  }
  const hours=message && Number.isFinite(cutoff) ? Math.max(0,(cutoff-message.ts)/3600000) : null;
  const callsOk=!undated && Number.isFinite(cutoff) && misses.length>=4;
  const messageOk=!undated && message!==null && cutoff-message.ts>=4*DAY;
  return {
    policy_unanswered_calls:misses.length,
    policy_unanswered_call_ids:misses.map(e=>e.id).filter(Boolean),
    policy_unanswered_message_hours:hours,
    policy_unanswered_message_fact_id:message?.id ?? null,
    policy_ignore_by_calls:callsOk,policy_ignore_by_message:messageOk,
    policy_ignore_eligible:callsOk || messageOk,
    policy_last_client_contact_at:lastContact===null ? null : new Date(lastContact).toISOString(),
    policy_last_unknown_contact_at:lastUnknown===null ? null : new Date(lastUnknown).toISOString(),
    policy_contact_dates_unknown:undated,
  };
}
