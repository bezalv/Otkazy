import { lookupSession } from '../pilot/general-session-lookup.mjs';
import { historiesMatch } from '../pilot/session-completeness.mjs';
import { chatMillisTimestamp } from '../time-precision.mjs';
import { REFUSAL_FIELDS, refusalOrigin } from '../refusal-transition.mjs';

const time = date => chatMillisTimestamp(date)?.getTime();
const valid = value => /^[1-9]\d{0,15}$/.test(String(value)) && Number.isSafeInteger(Number(value));
const matches = (list, chat, connector) => {
  if (!Array.isArray(list)) return false;
  const chats = list.filter(row => String(row.CHAT_ID) === chat);
  return chats.length === 1 && chats[0].CONNECTOR_ID === connector && /wappi/i.test(chats[0].CONNECTOR_TITLE);
};

// Битрикс иногда создаёт продолжение Wappi на контакте сразу после закрытия
// сессии сделки. Одного совпадения контакта или номера чата недостаточно.
export async function contactContinuation({ client, deal, chats, earlier, latest, cutoff, transitionId }) {
  const contact = String(deal.CONTACT_ID), id = String(deal.ID);
  const chat = String(latest.chatId), session = String(latest.sessionId);
  const entity = latest.chat?.[chat]?.entityId;
  const parts = typeof entity === 'string' ? entity.split('|') : [];
  const [connector, line] = parts;
  if (![contact,id,chat,session,line,transitionId].every(valid) || parts.length !== 4
      || parts.some(x => !x.trim()) || !matches(chats,chat,connector) || !time(cutoff)) return false;
  const customers = history => Object.values(history.message || {}).filter(m => {
    const user = history.users?.[m.senderid];
    return valid(m.senderid) && (user?.connector === true || user?.externalAuthId === 'imconnector')
      && time(m.date) < time(cutoff);
  });
  const replies = customers(latest);
  if (!replies.length || replies.some(m => String(m.senderid) !== String(replies[0].senderid))) return false;
  const first = Math.min(...replies.map(m => time(m.date)));
  // Только из напрямую привязанных CRM-дел, в той же линии, с тем же клиентом.
  const prior = earlier.filter(h => String(h.chatId) === chat && h.chat?.[chat]?.entityId === entity)
    .flatMap(customers).filter(m => String(m.senderid) === String(replies[0].senderid)
      && time(m.date) < first && first - time(m.date) <= 86400000);
  if (!prior.length) return false;
  const from = new Date(Math.max(...prior.map(m => time(m.date)))).toISOString();
  const bound = await lookupSession({client,dealId:id,contactId:contact,chatId:chat,sessionId:session,
    lineId:line,from,cutoff});
  if (bound.status !== 'found' || !(time(bound.session.dateCreate) <= first)) return false;
  const single = response => response?.total === 1 && !response.next && response.result?.length === 1;
  const byContact = await client.request('crm.deal.list',{filter:{CONTACT_ID:Number(contact)},select:['ID','CONTACT_ID']});
  if (!single(byContact) || String(byContact.result[0].ID) !== id
      || String(byContact.result[0].CONTACT_ID) !== contact) return false;
  const activities = await client.request('crm.activity.list',{
    filter:{PROVIDER_ID:'IMOPENLINES_SESSION',ASSOCIATED_ENTITY_ID:Number(session)},
    select:['ID','OWNER_TYPE_ID','OWNER_ID','ASSOCIATED_ENTITY_ID','CREATED']});
  const activity = activities.result?.[0];
  if (!single(activities) || String(activity.OWNER_TYPE_ID) !== '3' || String(activity.OWNER_ID) !== contact
      || String(activity.ASSOCIATED_ENTITY_ID) !== session || !(time(activity.CREATED) <= time(cutoff))) return false;
  const contacts = await client.request('imopenlines.crm.chat.get',{
    CRM_ENTITY_TYPE:'contact',CRM_ENTITY:Number(contact),ACTIVE_ONLY:'N'});
  if (!matches(contacts.result,chat,connector)) return false;
  for (const key of [{SESSION_ID:Number(session)}, {CHAT_ID:Number(chat)}]) {
    const {result} = await client.request('imopenlines.session.history.get',key);
    if (result?.chat?.[chat]?.entityId !== entity || !historiesMatch(latest,result,chat,session)) return false;
  }
  const current = (await client.request('crm.deal.get',{id:Number(id)})).result;
  if (String(current?.CONTACT_ID) !== contact || String(current.ID) !== id || current.STAGE_ID !== 'C23:LOSE') return false;
  const {result,next} = await client.request('crm.stagehistory.list',{entityTypeId:2,filter:{OWNER_ID:Number(id)},
    order:{CREATED_TIME:'DESC'},select:REFUSAL_FIELDS,start:0});
  const rows = Array.isArray(result) ? result : result?.items;
  if (!Array.isArray(rows) || rows[0]?.STAGE_ID !== 'C23:LOSE') return false;
  const origin = refusalOrigin(rows, {hasMore:next != null});
  return !!origin && String(origin.ID) === transitionId && time(origin.CREATED_TIME) === time(cutoff)
    && (origin !== rows[0] || !rows[1] || time(rows[1].CREATED_TIME) < time(cutoff));
}
