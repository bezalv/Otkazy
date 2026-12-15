// Доверие действует только для конкретного неизменённого объекта в этом процессе.
// JSON и произвольное копирование его не переносят.
const trusted = new WeakMap();
function snapshot(value) {
  try { return JSON.stringify(value); } catch { return null; }
}
export function trustNeutralReaction(event) {
  const state = snapshot(event);
  if (state !== null) trusted.set(event, state);
  return event;
}
export function isTrustedNeutralReaction(event) {
  const expected = event && trusted.get(event);
  return typeof expected === 'string' && snapshot(event) === expected;
}
// Автор и значение реакции остаются неизвестными. Допуск к анализу не
// превращает её в подтверждение согласия/отказа или реплику одной из сторон.
function plainReaction(event) {
  return event?.type === 'chat' && event.role === 'unknown' && event.direction === 'unknown'
    && typeof event.text === 'string'
    && event._has_audio !== true && event._has_files !== true && event._has_audio_transcript !== true
    && event.transcript == null && event.attachments == null && event.files == null && event.file_id == null;
}
const THUMB = /^👍[\u{1F3FB}-\u{1F3FF}]?\uFE0F?$/u;
const OK = /^(?:ок|ok)[.!]?$/iu;
// «Ок» на предложение или вопрос может менять смысл. Узкое исключение —
// подтверждённое уведомление об уже поступившей оплате и запуске заказа.
export function isUnattributedReaction(event, previous) {
  if (!plainReaction(event)) return false;
  if (THUMB.test(event.text.trim())) return true;
  if (!OK.test(event.text.trim()) || previous?.role !== 'Менеджер' || previous.direction !== 'outgoing'
      || !event.inference_session_id || event.inference_session_id !== previous.inference_session_id
      || previous._has_files || previous._has_audio || previous._role_source === 'semantic_inference') return false;
  const delay = Date.parse(event.date) - Date.parse(previous.date);
  return delay > 0 && delay <= 30 * 60_000 && /^(?:[а-яё -]{1,45},?\s*(?:доброе утро|добрый день|здравствуйте)[!.]?\s*)?(?:денежные средства поступили|оплата поступила)[,.!]\s*запуска(?:ю|ем) заказ в работу[.!]?$/iu.test(previous.text.trim());
}
export function isTrustedUnattributedReaction(event) {
  return event?._unattributed_reaction === true && plainReaction(event) && isTrustedNeutralReaction(event)
    && (THUMB.test(event.text.trim()) || OK.test(event.text.trim()));
}
export function copyNeutralReactionTrust(source, target) {
  if (isTrustedNeutralReaction(source) && snapshot(target) === snapshot(source)) trustNeutralReaction(target);
  return target;
}
