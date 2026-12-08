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
export function isUnattributedReaction(event) {
  return event?.type === 'chat' && event.role === 'unknown' && event.direction === 'unknown'
    && typeof event.text === 'string' && /^👍[\u{1F3FB}-\u{1F3FF}]?\uFE0F?$/u.test(event.text.trim())
    && event._has_audio !== true && event._has_files !== true && event._has_audio_transcript !== true
    && event.transcript == null && event.attachments == null && event.files == null && event.file_id == null;
}
export function isTrustedUnattributedReaction(event) {
  return event?._unattributed_reaction === true && isUnattributedReaction(event) && isTrustedNeutralReaction(event);
}
export function copyNeutralReactionTrust(source, target) {
  if (isTrustedNeutralReaction(source) && snapshot(target) === snapshot(source)) trustNeutralReaction(target);
  return target;
}
