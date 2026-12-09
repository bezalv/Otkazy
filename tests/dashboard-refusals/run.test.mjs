import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const root = new URL('../../integrations/sales-dashboard/server/', import.meta.url);
const [reportSource, pagesSource] = await Promise.all(['unlawful.js', 'refusal-pages.js'].map(p => readFile(new URL(p, root), 'utf8')));
const NOW = Date.parse('2030-06-15T12:00:00Z'), DAY = 86400000;
class FixedDate extends Date { constructor(...args) { super(...(args.length ? args : [NOW])); } static now() { return NOW; } }

function fakeClient(tables, { cap = 1000, fail, onRead } = {}) {
  const calls = [];
  return { calls, from(table) {
    const spec = { table, filters: [], orders: [], limit: Infinity, fields: '*' };
    const q = {
      select(fields) { spec.fields = fields; return q; },
      order(key, opts) { spec.orders.push([key, opts]); return q; },
      limit(value) { spec.limit = value; return q; },
      gt(k, v) { spec.filters.push([k, 'gt', v]); return q; },
      gte(k, v) { spec.filters.push([k, 'gte', v]); return q; },
      lt(k, v) { spec.filters.push([k, 'lt', v]); return q; },
      lte(k, v) { spec.filters.push([k, 'lte', v]); return q; },
      in(k, v) { spec.filters.push([k, 'in', v]); return q; },
      not(k, op, v) { assert.equal(op, 'is'); assert.equal(v, null); spec.filters.push([k, 'notNull']); return q; },
      then(resolve, reject) {
        return Promise.resolve().then(() => {
          calls.push(spec); onRead?.(spec, tables);
          if (fail?.(spec)) return { data: null, error: { message: 'synthetic page failure' } };
          let rows = [...(tables[table] || [])].filter(row => spec.filters.every(([k, op, v]) => {
            if (op === 'notNull') return row[k] != null;
            if (op === 'in') return v.includes(row[k]);
            if (row[k] == null) return false;
            return ({ gt: () => row[k] > v, gte: () => row[k] >= v, lt: () => row[k] < v, lte: () => row[k] <= v })[op]();
          }));
          rows.sort((a, b) => {
            for (const [key, opts] of spec.orders) {
              if (a[key] === b[key]) continue;
              if (a[key] == null) return opts.nullsFirst ? -1 : 1;
              if (b[key] == null) return opts.nullsFirst ? 1 : -1;
              const cmp = a[key] < b[key] ? -1 : 1;
              return opts.ascending ? cmp : -cmp;
            }
            return 0;
          });
          rows = rows.slice(0, Math.min(spec.limit, cap));
          return { data: rows.map(row => Object.fromEntries(spec.fields.split(',').map(s => s.trim()).map(k => [k, row[k]]))), error: null };
        }).then(resolve, reject);
      },
    };
    return q;
  } };
}

async function load(client) {
  const context = vm.createContext({ Date: FixedDate });
  const dep = values => new vm.SyntheticModule(Object.keys(values), function () { for (const [k, v] of Object.entries(values)) this.setExport(k, v); }, { context });
  const pages = new vm.SourceTextModule(pagesSource, { context });
  const modules = {
    './supabase.js': dep({ getClient: () => client, SupabaseNotConfiguredError: class extends Error {} }),
    './b24config.js': dep({ b24: { portal: 'crm.example.test' } }),
    './team.js': dep({ loadTeam: async () => ({ allIds: [1], activeOn: id => id === 1 }) }),
    './users.js': dep({ getUserNames: async ids => Object.fromEntries(ids.map(id => [id, 'Test manager'])) }),
    './refusal-pages.js': pages,
  };
  const report = new vm.SourceTextModule(reportSource, { context });
  await report.link(specifier => modules[specifier]);
  await report.evaluate();
  return { report: report.namespace, pages: pages.namespace };
}

function fixture(n = 2205) {
  const deals = Array.from({ length: n }, (_, i) => ({ id: i + 1, deal_id: i + 1, title: `Synthetic ${i + 1}`, assigned_by_id: i % 13 ? 1 : 9, lose_date: new Date(NOW - (i % 200) * DAY).toISOString(), opportunity: 100, currency: 'RUB' }));
  const old = deals.map(d => ({ id: d.id, deal_id: d.deal_id, processed_at: '2029-01-01T00:00:00+00:00', ai_verdict: 'неправомерен', ai_reason_class: 'other' }));
  const latest = deals.map(d => ({ id: n + d.id, deal_id: d.deal_id, processed_at: '2030-06-15T10:00:00+00:00', ai_verdict: d.id % 3 ? 'неправомерен' : 'правомерен', ai_reason_class: d.id % 3 ? 'other' : 'price' }));
  return { lost_deals: deals, lost_deal_analyses: [...old, ...latest], deal_comments: deals.map(d => ({ deal_id: d.deal_id, comment: `Synthetic comment ${d.deal_id}` })) };
}

test('полная история > 1000: обе таблицы, комментарии и недельные суммы без потерь', async () => {
  const data = fixture(), client = fakeClient(data), { report } = await load(client);
  const wrong = await report.buildUnlawfulRefusals('all');
  const price = await report.buildJustifiedPriceRefusals('all');
  const expected = data.lost_deals.filter(d => d.assigned_by_id === 1);
  assert.equal(wrong.meta.count, expected.filter(d => d.id % 3).length);
  assert.equal(price.meta.count, expected.filter(d => !(d.id % 3)).length);
  assert.ok(wrong.meta.count > 1000);
  assert.equal(new Set(wrong.data.map(d => d.dealId)).size, wrong.data.length);
  for (const d of [...wrong.data, ...price.data]) assert.equal(d.comment, `Synthetic comment ${d.dealId}`);
  const weekly = await report.buildWeeklyRefusals();
  assert.equal(weekly.data.reduce((sum, w) => sum + w.neprav, 0), wrong.meta.count);
  assert.equal(weekly.data.reduce((sum, w) => sum + w.price, 0), price.meta.count);
  for (const call of client.calls.filter(c => c.table === 'deal_comments')) assert.ok(call.filters.find(f => f[1] === 'in')[2].length <= 200);
});

test('серверный лимит ниже размера страницы не обрывает чтение', async () => {
  const data = fixture(211), client = fakeClient(data, { cap: 37 }), { report } = await load(client);
  const result = await report.buildUnlawfulRefusals('all');
  assert.equal(result.meta.count, data.lost_deals.filter(d => d.assigned_by_id === 1 && d.id % 3).length);
});

test('периоды и произвольный диапазон сохраняют полный состав', async () => {
  const data = fixture(), { report } = await load(fakeClient(data));
  for (const [period, days] of [['week', 7], ['month', 30], ['quarter', 90]]) {
    const result = await report.buildUnlawfulRefusals(period);
    const expected = data.lost_deals.filter(d => d.assigned_by_id === 1 && d.id % 3 && Date.parse(d.lose_date) >= NOW - days * DAY);
    assert.equal(result.meta.count, expected.length);
  }
  const custom = await report.buildUnlawfulRefusals({ from: '2030-06-01', to: '2030-06-15' });
  const expected = data.lost_deals.filter(d => d.assigned_by_id === 1 && d.id % 3 && d.lose_date >= '2030-06-01' && d.lose_date < '2030-06-16');
  assert.equal(custom.meta.count, expected.length);
});

test('последний анализ определяется временем, микросекундами, NULLS LAST и id', async () => {
  const { pages } = await load(fakeClient({}));
  const a = { id: 1, processed_at: '2030-01-01T00:00:00.123456+00:00' };
  const b = { id: 9, processed_at: '2030-01-01T00:00:00.123455+00:00' };
  assert.ok(pages.compareAnalysisRecency(a, b) > 0);
  assert.ok(pages.compareAnalysisRecency(a, { id: 10, processed_at: null }) > 0);
  assert.ok(pages.compareAnalysisRecency({ ...a, id: 2 }, a) > 0);
  const data = fixture(2);
  data.lost_deal_analyses.push({ id: 5, deal_id: 2, processed_at: '2031-01-01T00:00:00Z', ai_verdict: 'правомерен', ai_reason_class: 'price' });
  data.lost_deal_analyses.push({ id: 6, deal_id: 2, processed_at: '2028-01-01T00:00:00Z', ai_verdict: 'неправомерен' });
  data.lost_deal_analyses.push({ id: 7, deal_id: 2, processed_at: null, ai_verdict: 'неправомерен' });
  const { report } = await load(fakeClient(data));
  assert.equal((await report.buildUnlawfulRefusals('all')).meta.count, 0);
  assert.equal((await report.buildJustifiedPriceRefusals('all')).meta.count, 1);
});

for (const table of ['lost_deal_analyses', 'lost_deals', 'deal_comments']) {
  test(`ошибка следующей страницы ${table} не превращается в частичный успешный отчёт`, async () => {
    const { report } = await load(fakeClient(fixture(), { cap: 50, fail: c => c.table === table && c.filters.some(([k, op, v]) => op === 'gt' && v > 0) }));
    await assert.rejects(report.buildUnlawfulRefusals('all'), /synthetic page failure/);
  });
}

test('новые вставки ограничены верхним id на начало обхода', async () => {
  const data = { rows: [{ id: 1 }, { id: 2 }] }; let inserted = false;
  const client = fakeClient(data, { cap: 1, onRead: c => {
    if (!inserted && c.filters.some(f => f[1] === 'gt')) { inserted = true; data.rows.push({ id: 3 }); }
  } });
  const { pages } = await load(client);
  const rows = await pages.readAllRows(() => client.from('rows').select('id'), { label: 'rows' });
  assert.equal(rows.map(r => r.id).join(','), '1,2');
});

test('пустая база даёт пустые таблицы и графики', async () => {
  const { report } = await load(fakeClient({}));
  assert.equal((await report.buildUnlawfulRefusals('all')).meta.count, 0);
  assert.equal((await report.buildWeeklyRefusals()).meta.weeks, 0);
});
