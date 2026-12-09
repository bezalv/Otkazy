// Полное чтение REST-таблицы по уникальному числовому ключу.
// limit() не отменяет серверный max_rows: продолжаем даже после короткой страницы.
export async function readAllRows(makeQuery, { key = 'id', label, pageSize = 500 } = {}) {
  const checked = async (query) => {
    const { data, error } = await query;
    if (error) throw new Error(`Supabase ${label}: ${error.message}`);
    if (!Array.isArray(data)) throw new Error(`Supabase ${label}: некорректная страница`);
    return data;
  };
  const numericKey = (row) => {
    const value = Number(row[key]);
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`Supabase ${label}: некорректный ключ ${key}`);
    }
    return value;
  };
  // Новые вставки, появившиеся во время обхода, прочитаются в следующем запросе.
  const head = await checked(makeQuery().order(key, { ascending: false }).limit(1));
  if (!head.length) return [];
  const ceiling = numericKey(head[0]);
  const rows = [];
  let cursor = 0;
  while (cursor < ceiling) {
    const page = await checked(makeQuery().gt(key, cursor).lte(key, ceiling)
      .order(key, { ascending: true }).limit(pageSize));
    if (!page.length) break;
    for (const row of page) {
      const value = numericKey(row);
      if (value <= cursor || value > ceiling) {
        throw new Error(`Supabase ${label}: нарушен порядок страниц`);
      }
      rows.push(row);
      cursor = value;
    }
  }
  return rows;
}

// processed_at DESC NULLS LAST, id DESC. Не теряем микросекунды PostgreSQL
// при сравнении двух времён внутри одной миллисекунды JavaScript.
export function compareAnalysisRecency(a, b) {
  if (a.processed_at == null || b.processed_at == null) {
    if (a.processed_at != null) return 1;
    if (b.processed_at != null) return -1;
  } else {
    const delta = Date.parse(a.processed_at) - Date.parse(b.processed_at);
    if (delta) return delta;
    const fraction = (s) => Number((String(s).match(/\.(\d+)/)?.[1] || '').padEnd(9, '0').slice(0, 9));
    const subms = fraction(a.processed_at) - fraction(b.processed_at);
    if (subms) return subms;
  }
  return Number(a.id) - Number(b.id);
}
