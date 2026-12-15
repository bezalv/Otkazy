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
const GREETING = /^(?:здравствуйте|здравствуй|добрый день|доброе утро|добрый вечер|привет)[!.]?$/iu;
const DIMENSION = /^(?:в таком исполнении\?\s*)?\d{2,4}\s*(?:мм\s*)?(высот[аы]|ширин[аы])\?$/iu;
const YES = /^да[.!]?$/iu;

// Только после независимой проверки всех сообщений и ответа модели.
// Сохраняем текст в контексте без стороны и без права ссылаться на него.
export function isBackgroundReply(entries,index) {
  const current = entries[index], event = current.item;
  if (!plainReaction(event) || !event.inference_session_id) return false;
  const text = event.text.trim();
  const sameSession = row => row?.item.inference_session_id === event.inference_session_id;
  if (GREETING.test(text)) return true;
  if (/^зд\.?$/iu.test(text)) {
    const next = entries[index+1];
    return sameSession(next) && GREETING.test(next.text.trim()) && next.timestamp-current.timestamp<=10000;
  }
  // Размер подтверждается встречным уточнением менеджера. Отдельное «да»
  // обрабатываем только внутри быстрой серии «оценка варианта, да, файл,
  // вопрос о размере». Ответ на вопрос или предложение сюда не относится.
  let question = index;
  if (YES.test(text)) {
    const prior=entries[index-1], file=entries[index+1];
    if (!sameSession(prior) || !sameSession(file) || file.item.non_audio_attachment_only !== true
        || !/^(?:этот |такой )?вариант (?:отличный|хороший)(?:, [а-яё ]{1,40})?[.!]?$/iu.test(prior.text.trim())
        || /не подходит|отказ|отмен|заказ|цен|куп|дорог|дешев|соглас|буд[уе]|передум/iu.test(prior.text)) return false;
    question=index+2;
    if (!entries[question] || entries[question].timestamp-prior.timestamp>10000
        || entries.slice(index-1,question+1).some(x=>x.simultaneous)) return false;
  }
  const ask=entries[question], answer=entries[question+1];
  const dimension=DIMENSION.exec(ask.text.trim());
  if (!dimension || !sameSession(ask) || !sameSession(answer) || ask.simultaneous || answer.simultaneous
      || answer.observed!=='manager' || answer.timestamp-ask.timestamp>10*60000) return false;
  const response=answer.text.trim();
  return /^высот/iu.test(dimension[1]) ? /^по высоте уточн(?:яю|ю)[.!]?$/iu.test(response)
    : /^по ширине уточн(?:яю|ю)[.!]?$/iu.test(response);
}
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
    && (THUMB.test(event.text.trim()) || OK.test(event.text.trim())
      || (event._background_reply === true && (GREETING.test(event.text.trim()) || /^зд\.?$/iu.test(event.text.trim())
        || DIMENSION.test(event.text.trim()) || YES.test(event.text.trim()))));
}
export function copyNeutralReactionTrust(source, target) {
  if (isTrustedNeutralReaction(source) && snapshot(target) === snapshot(source)) trustNeutralReaction(target);
  return target;
}
