// Таблица «Неправомерные отказы» для вкладки «Отказы ИИ».
// Источник — Supabase: lost_deals + lost_deal_analyses.
//
// «Неправомерный отказ»:
//   1) по каждому deal_id берём ПОСЛЕДНИЙ анализ из lost_deal_analyses
//      (processed_at DESC NULLS LAST, затем id DESC);
//   2) оставляем те, где ai_verdict = 'неправомерен' (строго это значение);
//   3) из lost_deals берём сделки с lose_date в выбранном периоде;
//   4) пересечение по deal_id, сортировка по lose_date DESC.
// Вердикт считается по ВСЕМ анализам (без фильтра по периоду); период бьёт только lose_date.
//
// service-role ключ — только на сервере (config.supabaseServiceKey), во фронт не уходит.
import { getClient, SupabaseNotConfiguredError } from './supabase.js';
import { b24 } from './b24config.js';
import { loadTeam } from './team.js';
import { getUserNames } from './users.js';
import { readAllRows, compareAnalysisRecency } from './refusal-pages.js';

// Период → окно в днях (rolling, к секунде, как now()-interval в SQL). all = без фильтра.
const PERIOD_DAYS = { week: 7, month: 30, quarter: 90, all: null };
const DAY_MS = 86_400_000;
const COMMENT_BATCH_SIZE = 200;

// Клиент и ошибка «ключ не настроен» — общие для серверных модулей (server/supabase.js).
// Реэкспорт, чтобы index.js продолжал импортировать SupabaseNotConfiguredError отсюда.
export { SupabaseNotConfiguredError };

function normPeriod(p) {
  const key = String(p || '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(PERIOD_DAYS, key) ? key : 'week';
}

// Валидная календарная дата YYYY-MM-DD.
function isDateOnly(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(new Date(s).getTime());
}

// Окно по lose_date: произвольный диапазон главнее пресета, но только если переданы
// ОБА валидных from/to. Один из двух → диапазон неполный, откат на period. to<from → swap.
function resolveWindow(params) {
  const { period: periodInput, from: fromInput, to: toInput } =
    typeof params === 'string' ? { period: params } : (params || {});
  let from = fromInput, to = toInput;
  if (isDateOnly(from) && isDateOnly(to)) {
    if (to < from) { const t = from; from = to; to = t; }
    // Диапазон считаем тем же способом, что и пресеты: календарная дата → UTC-инстант
    // (toISOString), сравнение против timestamptz. [from 00:00 ... весь день to] =
    // lose_date >= from AND < (to+1д).
    return { useRange: true, from, to, fromISO: new Date(from).toISOString(), toISO: new Date(new Date(to).getTime() + DAY_MS).toISOString() };
  }
  const period = normPeriod(periodInput);
  return { useRange: false, period, days: PERIOD_DAYS[period] };
}

// Неделя (ISO) от даты: понедельник (= date_trunc('week')) + номер ISO-недели/года.
// Считаем в UTC, чтобы совпадало с date_trunc/EXTRACT на стороне Postgres (TZ=UTC).
function mondayInfo(monday) {
  const thursday = new Date(monday); thursday.setUTCDate(monday.getUTCDate() + 3);
  const isoYear = thursday.getUTCFullYear();
  const firstThu = new Date(Date.UTC(isoYear, 0, 4));
  const firstMon = new Date(firstThu); firstMon.setUTCDate(firstThu.getUTCDate() - ((firstThu.getUTCDay() + 6) % 7));
  const isoWeek = 1 + Math.round((monday - firstMon) / (7 * DAY_MS));
  return { weekStart: monday.toISOString().slice(0, 10), isoYear, isoWeek };
}
function weekInfo(loseDate) {
  const dt = new Date(loseDate);
  const base = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()));
  const monday = new Date(base); monday.setUTCDate(base.getUTCDate() - ((base.getUTCDay() + 6) % 7));
  return mondayInfo(monday);
}
// Непрерывный недельный ряд: вставляем пропущенные недели нулями (gap-fill).
function gapFill(sorted) {
  if (!sorted.length) return [];
  const byStart = new Map(sorted.map((b) => [b.weekStart, b]));
  const out = [];
  const cur = new Date(sorted[0].weekStart + 'T00:00:00Z');
  const end = new Date(sorted[sorted.length - 1].weekStart + 'T00:00:00Z');
  while (cur <= end) {
    const ws = cur.toISOString().slice(0, 10);
    out.push(byStart.get(ws) || { ...mondayInfo(new Date(cur)), neprav: 0, price: 0 });
    cur.setUTCDate(cur.getUTCDate() + 7);
  }
  return out;
}

// Глобальный диапазон дат отказов (min/max lose_date) — для подсказки и префилла в UI.
// Кэшируем на 5 минут, чтобы не дёргать БД на каждый запрос.
let _rangeCache = null;
async function getLoseDateRange(supabase) {
  if (_rangeCache && Date.now() - _rangeCache.at < 300_000) return _rangeCache.value;
  const [low, high] = await Promise.all([
    supabase.from('lost_deals').select('lose_date').not('lose_date', 'is', null).order('lose_date', { ascending: true }).limit(1),
    supabase.from('lost_deals').select('lose_date').not('lose_date', 'is', null).order('lose_date', { ascending: false }).limit(1),
  ]);
  if (low.error || high.error) throw new Error(`Supabase lose_date range: ${(low.error || high.error).message}`);
  const lo = low.data, hi = high.data;
  const min = lo?.[0]?.lose_date ? lo[0].lose_date.slice(0, 10) : null;
  const max = hi?.[0]?.lose_date ? hi[0].lose_date.slice(0, 10) : null;
  const value = { min, max };
  _rangeCache = { value, at: Date.now() };
  return value;
}

// Порядок страниц — по id, а актуальность анализа — по processed_at, затем id.
function lastAnalysisByDeal(analyses) {
  const lastByDeal = new Map();
  for (const a of analyses) {
    const previous = lastByDeal.get(a.deal_id);
    if (!previous || compareAnalysisRecency(a, previous) > 0) lastByDeal.set(a.deal_id, a);
  }
  return lastByDeal;
}

function readAnalyses(supabase) {
  return readAllRows(() => supabase.from('lost_deal_analyses')
    .select('deal_id, ai_verdict, ai_reason_class, processed_at, id'), { label: 'lost_deal_analyses' });
}

async function readComments(supabase, ids) {
  const comments = [];
  // Ограничиваем длину URL с IN, отдельно проверяем полноту каждой пачки.
  for (let start = 0; start < ids.length; start += COMMENT_BATCH_SIZE) {
    const batch = ids.slice(start, start + COMMENT_BATCH_SIZE);
    comments.push(...await readAllRows(() => supabase.from('deal_comments')
      .select('deal_id, comment').in('deal_id', batch), { key: 'deal_id', label: 'deal_comments' }));
  }
  return comments;
}

// Общий сборщик таблицы отказов. Эндпоинты отличаются ТОЛЬКО предикатом по последнему
// анализу (predicate). Всё остальное (окно по периоду/диапазону, резолв managerName,
// сборка ссылки, формат ответа) — одинаковое.
async function buildRefusalTable(params, predicate) {
  const win = resolveWindow(params);
  const supabase = getClient();

  // (а) все страницы анализов, затем свёртка до последнего по deal_id.
  const analyses = await readAnalyses(supabase);

  const lastByDeal = lastAnalysisByDeal(analyses || []);
  const wanted = new Set();
  for (const [dealId, a] of lastByDeal) if (predicate(a)) wanted.add(dealId);

  // (б) потерянные сделки в периоде: произвольный диапазон, либо пресет, либо all (без фильтра).
  const cutoff = win.days != null ? new Date(Date.now() - win.days * DAY_MS).toISOString() : null;
  const deals = await readAllRows(() => {
    let query = supabase.from('lost_deals')
      .select('id, deal_id, title, assigned_by_id, lose_date, opportunity, currency');
    if (win.useRange) query = query.gte('lose_date', win.fromISO).lt('lose_date', win.toISO);
    else if (cutoff) query = query.gte('lose_date', cutoff);
    return query;
  }, { label: 'lost_deals' });

  // (в) пересечение по deal_id + состав отдела + сортировка по lose_date DESC.
  // Состав берём НА ДАТУ ОТКАЗА: сделки уволенного остаются в истории тех месяцев,
  // когда он работал, но в свежих периодах его уже нет.
  const team = await loadTeam();
  const inTeamOnLoseDate = (d) => {
    const id = Number(d.assigned_by_id);
    if (!id) return false;                       // без ответственного — не наш случай
    const day = d.lose_date ? String(d.lose_date).slice(0, 10) : null;
    return day ? team.activeOn(id, day) : team.allIds.includes(id);
  };
  const matched = (deals || [])
    .filter((d) => wanted.has(d.deal_id) && inTeamOnLoseDate(d))
    .sort((a, b) => new Date(b.lose_date).getTime() - new Date(a.lose_date).getTime());

  // Имена менеджеров — через тот же справочник, что и рейтинг/планы (users.getUserNames).
  const names = await getUserNames(matched.map((d) => d.assigned_by_id));

  const data = matched.map((d) => {
    const managerId = d.assigned_by_id || null;
    // getUserNames уже отдаёт «ID {id}» для нерезолвленных, но подстрахуемся явно.
    const managerName = managerId != null ? (names[Number(managerId)] || `ID ${managerId}`) : '—';
    return {
      dealId: d.deal_id,
      title: d.title || null,
      managerId,
      managerName,
      amount: Number(d.opportunity) || 0,
      currency: d.currency || 'RUB',
      loseDate: d.lose_date || null,
    };
  });

  // Комментарии — из ОТДЕЛЬНОЙ таблицы deal_comments (lost_deals не трогаем, её перезаписывает
  // пайплайн синхронизации). Нет записи → пустая строка.
  if (data.length) {
    const cs = await readComments(supabase, data.map((r) => r.dealId));
    const cmap = new Map((cs || []).map((c) => [Number(c.deal_id), c.comment]));
    data.forEach((r) => { r.comment = cmap.get(Number(r.dealId)) || ''; });
  }

  const dataRange = await getLoseDateRange(supabase);

  // В meta — фактически применённый фильтр (для отладки): диапазон или пресет + доступный
  // диапазон дат (dataRange) для подсказки/префилла в UI.
  const base = { count: data.length, portalBase: `https://${b24.portal}`, dataRange };
  const meta = win.useRange
    ? { ...base, period: 'custom', from: win.from, to: win.to }
    : { ...base, period: win.period };

  return { success: true, data, meta };
}

// Неправомерные отказы: последний анализ с вердиктом 'неправомерен'.
export function buildUnlawfulRefusals(params = {}) {
  return buildRefusalTable(params, (a) => a.ai_verdict === 'неправомерен');
}

// Правомерные отказы по цене: последний анализ 'правомерен' И причина 'price'.
export function buildJustifiedPriceRefusals(params = {}) {
  return buildRefusalTable(params, (a) => a.ai_verdict === 'правомерен' && a.ai_reason_class === 'price');
}

// Недельный ряд по ВСЕЙ истории lose_date: кол-во неправомерных и «дорого» по неделям.
// Категория сделки — по последнему анализу (тот же хелпер, что и у таблиц). Без фильтра периода.
export async function buildWeeklyRefusals() {
  const supabase = getClient();

  const analyses = await readAnalyses(supabase);

  const lastByDeal = lastAnalysisByDeal(analyses || []);
  const neprav = new Set(), price = new Set();
  for (const [dealId, a] of lastByDeal) {
    if (a.ai_verdict === 'неправомерен') neprav.add(dealId);
    else if (a.ai_verdict === 'правомерен' && a.ai_reason_class === 'price') price.add(dealId);
  }

  const deals = await readAllRows(() => supabase.from('lost_deals')
    .select('id, deal_id, lose_date, assigned_by_id').not('lose_date', 'is', null), { label: 'lost_deals' });

  // Тот же отбор по составу отдела, что и в таблицах, — иначе график и таблица разошлись бы.
  const team = await loadTeam();

  // Бакетим по неделе (понедельник).
  const buckets = new Map();
  for (const d of deals || []) {
    const inN = neprav.has(d.deal_id), inP = price.has(d.deal_id);
    if (!inN && !inP) continue;
    if (!team.activeOn(Number(d.assigned_by_id), String(d.lose_date).slice(0, 10))) continue;
    const wi = weekInfo(d.lose_date);
    let b = buckets.get(wi.weekStart);
    if (!b) { b = { ...wi, neprav: 0, price: 0 }; buckets.set(wi.weekStart, b); }
    if (inN) b.neprav++;
    if (inP) b.price++;
  }

  const sorted = [...buckets.values()].sort((a, b) => (a.weekStart < b.weekStart ? -1 : 1));
  const data = gapFill(sorted);

  return {
    success: true,
    data,
    meta: { weeks: data.length, from: data[0]?.weekStart || null, to: data[data.length - 1]?.weekStart || null },
  };
}

// Сохранение комментария к сделке: upsert в deal_comments по deal_id.
// Пустая строка разрешена (= очистка). Текст режем до 5000 символов.
export async function saveDealComment({ dealId, comment } = {}) {
  const id = Number(dealId);
  if (!Number.isFinite(id) || id <= 0) {
    const e = new Error('dealId обязателен и должен быть числом');
    e.status = 400;
    throw e;
  }
  let text = typeof comment === 'string' ? comment : '';
  if (text.length > 5000) text = text.slice(0, 5000);

  const supabase = getClient();
  const { data, error } = await supabase
    .from('deal_comments')
    .upsert({ deal_id: id, comment: text, updated_at: new Date() }, { onConflict: 'deal_id' })
    .select('deal_id, comment, updated_at')
    .single();
  if (error) throw new Error(`Supabase deal_comments: ${error.message}`);

  return { success: true, data: { dealId: data.deal_id, comment: data.comment, updatedAt: data.updated_at } };
}
