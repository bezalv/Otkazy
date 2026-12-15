import { exactMillisTimestamp } from './time-precision.mjs';

export const REFUSAL_FIELDS = Object.freeze([
  'ID', 'STAGE_ID', 'CREATED_TIME', 'CATEGORY_ID', 'STAGE_SEMANTIC_ID', 'TYPE_ID',
]);
const DIRECT_TRANSFER_MS = 5 * 60 * 1000;

// История идёт от новых записей к старым. При переносе между воронками
// Б24 добавляет отдельную строку (тип 5), даже если исход не менялся.
// Возвращаем исходную строку с её собственными ID и временем, не меняя журнал.
export function refusalOrigin(rows, { hasMore = false } = {}) {
  const head = rows?.[0], prior = rows?.[1];
  if (head?.STAGE_ID !== 'C23:LOSE') throw new Error('История стадий ещё не подтверждает текущий отказ');
  const moved = String(head.TYPE_ID) === '5'
    || (prior?.CATEGORY_ID != null && String(prior.CATEGORY_ID) !== '23');
  if (!moved) return head;

  const movedAt = exactMillisTimestamp(head.CREATED_TIME);
  if (!movedAt || !prior || (head.STAGE_SEMANTIC_ID != null && head.STAGE_SEMANTIC_ID !== 'F')) {
    throw new Error('Не подтверждена история переноса');
  }
  const ids = new Set();
  let origin = head, previous = Infinity;
  for (const [index, row] of rows.entries()) {
    const id = String(row?.ID ?? ''), time = exactMillisTimestamp(row?.CREATED_TIME);
    if (!/^[1-9]\d{0,29}$/.test(id) || ids.has(id) || !time || time.getTime() >= previous
        || typeof row.STAGE_ID !== 'string' || !row.STAGE_ID) {
      throw new Error('Неоднозначная история переноса');
    }
    ids.add(id);
    previous = time.getTime();
    if (!index) continue;
    // Перевод из работы (включая паузу) сам является новым отказом.
    // Смена разновидности отказа внутри старой воронки цепочку не прерывает.
    if (['P', 'S'].includes(row.STAGE_SEMANTIC_ID)) return origin;
    if (row.STAGE_SEMANTIC_ID !== 'F') throw new Error('Неизвестен результат стадии до переноса');
    if (movedAt.getTime() - previous > DIRECT_TRANSFER_MS) return null;
    origin = row;
  }
  if (hasMore || String(origin.TYPE_ID) === '5') throw new Error('Не найдено начало цепочки отказов');
  return origin;
}
