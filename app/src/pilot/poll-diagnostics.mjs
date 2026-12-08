// Только фиксированные коды: внешние сообщения ошибок, URL и SQL не сохраняем.
const messages = new Map([
  ['История ещё не подтверждает текущую стадию', 'stage_history_mismatch'],
  ['Порядок истории стадий неоднозначен', 'stage_history_ambiguous'],
  ['Неизвестна стадия сделки', 'deal_stage_unknown'],
  ['Некорректная история стадий', 'stage_history_invalid'],
  ['Неполная страница истории стадий', 'stage_history_incomplete'],
  ['Неполная первая страница истории', 'stage_history_incomplete'],
  ['Некорректная дата перехода', 'stage_history_date_invalid'],
  ['Дата перехода изменилась', 'stage_history_changed'],
  ['Некорректная страница переходов', 'history_page_invalid'],
  ['Не подтверждена полнота переходов', 'history_page_incomplete'],
  ['Некорректный переход в отказ', 'history_event_invalid'],
  ['Не подтверждены сохранённые переходы', 'queue_evidence_invalid'],
  ['Достигнут предел страниц', 'history_page_limit'],
]);
const codes = new Set(['QUERY_LIMIT_EXCEEDED', 'OPERATION_TIME_LIMIT', 'INTERNAL_SERVER_ERROR',
  'BITRIX_LIMITER_QUEUE_TIMEOUT', 'BITRIX_LIMITER_QUEUE_FULL', 'ETIMEDOUT', 'ECONNRESET',
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', '57014', '28P01', '28000']);
export function pollErrorCode(error) {
  if (messages.has(error?.message)) return messages.get(error.message);
  if (codes.has(error?.code)) return error.code;
  if (error?.name === 'BitrixError') return [401,403,404,429,500,502,503,504].includes(error.status)
    ? `bitrix_http_${error.status}` : 'bitrix_request_failed';
  return 'unexpected_error';
}
