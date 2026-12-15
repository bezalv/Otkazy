import { exactMillisTimestamp } from '../time-precision.mjs';
import { readCurrentRefusal } from '../live/index.mjs';
import { pollErrorCode } from './poll-diagnostics.mjs';

const eventKey = id => `bitrix24:deal-stage-history:${id}`;

// Ищем переходы, а не изменённые карточки. Каждый проход заново читает окно
// пилота: поздняя история не теряется. ID-пагинация не сдвигается от удаления
// предыдущих строк. Очередь хранит дедупликацию и подтверждает уже принятые ID.
export async function pollPilotRefusals({ bitrix, queue, enabledAt, maxPages = 100,
  findKnown = async () => new Set(), onIssue = async () => {}, transferCache = new Map() } = {}) {
  const start = exactMillisTimestamp(enabledAt);
  if (!start || !bitrix?.request || !queue?.enqueue || typeof findKnown !== 'function'
      || typeof onIssue !== 'function' || !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 1000) {
    throw new TypeError('Не заданы границы пилота');
  }
  const summary = { status: 'ok', seen: 0, queued: 0, alreadyQueued: 0, ignored: 0, errors: [] };
  let after = '0';
  for (let page = 0; page < maxPages; page++) {
    const response = await bitrix.request('crm.stagehistory.list', {
      entityTypeId: 2,
      filter: { CATEGORY_ID: 23, STAGE_ID: 'C23:LOSE', '>=CREATED_TIME': start.toISOString(), '>ID': after },
      select: ['ID', 'OWNER_ID', 'CATEGORY_ID', 'STAGE_ID', 'CREATED_TIME'],
      order: { ID: 'ASC' }, start: 0,
    });
    const items = Array.isArray(response?.result) ? response.result : response?.result?.items;
    if (!Array.isArray(items) || items.length > 50) throw new Error('Некорректная страница переходов');
    const next = response.next, hasNext = next !== undefined && next !== null && next !== false;
    const hasTotal = response.total !== undefined && response.total !== null;
    const total = Number(response.total);
    if ((hasTotal && (!Number.isSafeInteger(total) || total < items.length))
        || (hasNext && (!items.length || Number(next) !== items.length || (hasTotal && total <= items.length)))
        || (!hasNext && ((hasTotal && total !== items.length) || (!hasTotal && items.length === 50)))) {
      throw new Error('Не подтверждена полнота переходов');
    }
    const events = items.map(item => {
      const historyId = String(item?.ID ?? ''), dealId = String(item?.OWNER_ID ?? '');
      const date = exactMillisTimestamp(item?.CREATED_TIME);
      if (!/^[1-9]\d{0,29}$/.test(historyId) || BigInt(historyId) <= BigInt(after)
          || !/^[1-9]\d{0,9}$/.test(dealId) || Number(dealId) > 2147483647
          || Number(item.CATEGORY_ID) !== 23 || item.STAGE_ID !== 'C23:LOSE'
          || !date || date < start) throw new Error('Некорректный переход в отказ');
      after = historyId;
      return { historyId, dealId: Number(dealId), loseDate: date.toISOString(), requestKey: eventKey(historyId) };
    });
    const known = await findKnown(events);
    if (!(known instanceof Set) || [...known].some(key => !events.some(event => event.requestKey === key))) {
      throw new Error('Не подтверждены сохранённые переходы');
    }
    for (const event of events) {
      summary.seen++;
      if (known.has(event.requestKey)) { summary.alreadyQueued++; continue; }
      // При переносе ключ очереди принадлежит исходному отказу. Кешируем
      // только проверенные переносы до перезапуска, после него защитит БД.
      const cacheKey = [event.requestKey, event.dealId, event.loseDate, enabledAt].join('/');
      if (transferCache.has(cacheKey)) {
        if (transferCache.get(cacheKey)) summary.alreadyQueued++; else summary.ignored++;
        continue;
      }
      let current;
      try {
        current = await readCurrentRefusal(bitrix, event.dealId);
        if (current?.observed.historyId === event.historyId && current.observed.loseDate !== event.loseDate) {
          throw new Error('Дата перехода изменилась');
        }
      } catch (error) {
        // Изолируем только чтение одной сделки. Ошибку записи очереди нельзя
        // скрывать: неизвестный COMMIT повторяется по тому же ключу.
        const issue = { deal_id: event.dealId, history_id: event.historyId, code: pollErrorCode(error) };
        summary.errors.push(issue);
        summary.status = 'partial';
        await onIssue(issue);
        continue;
      }
      if (current?.observed.historyId !== event.historyId) { summary.ignored++; continue; }
      const { transition } = current;
      if (!transition || Date.parse(transition.loseDate) < start.getTime()) {
        transferCache.set(cacheKey, false);
        summary.ignored++;
        continue;
      }
      const result = await queue.enqueue({ requestKey: eventKey(transition.historyId), dealId: event.dealId,
        loseDate: transition.loseDate, triggerType: 'live', silent: false, screenshots: true });
      if (transition.historyId !== event.historyId) transferCache.set(cacheKey, true);
      if (result.created) summary.queued++; else summary.alreadyQueued++;
    }
    if (!hasNext) return summary;
  }
  throw new Error('Достигнут предел страниц');
}
