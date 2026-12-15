import assert from 'node:assert/strict';
import test from 'node:test';
import { refusalOrigin, REFUSAL_FIELDS } from '../../app/src/refusal-transition.mjs';
import { readCurrentTransition } from '../../app/src/live/index.mjs';
import { pollPilotRefusals } from '../../app/src/pilot/live-poll.mjs';
import { currentLossDate } from '../../app/src/retry/schedule.mjs';
import { collectDeal, resolveCurrentTransition } from '../../app/src/collect/index.mjs';

const enabledAt = '2026-11-12T06:55:09.574Z';
const row = (ID, STAGE_ID, CATEGORY_ID, STAGE_SEMANTIC_ID, TYPE_ID, CREATED_TIME) =>
  ({ ID, OWNER_ID: 42, STAGE_ID, CATEGORY_ID, STAGE_SEMANTIC_ID, TYPE_ID, CREATED_TIME });
const moved = row(105, 'C23:LOSE', 23, 'F', 5, '2026-12-10T06:33:29+03:00');
const fresh = row(104, '8', 0, 'F', 3, '2026-12-10T06:31:07+03:00');
const active = row(103, 'UC_3K2UUR', 0, 'P', 1, '2026-12-09T06:30:00+03:00');
const old = row(102, 'LOSE', 0, 'F', 3, '2026-03-17T07:16:47+03:00');
const created = row(101, 'UC_3K2UUR', 0, 'P', 1, '2025-10-13T15:16:32+03:00');
const effective = '2026-12-10T03:31:07.000Z';

function fixture(rows) {
  const calls = [], jobs = new Map(), transferCache = new Map();
  const bitrix = { async request(method, body) {
    calls.push(method);
    if (method === 'crm.deal.get') return { result: { ID: '42', STAGE_ID: 'C23:LOSE', ASSIGNED_BY_ID: '65' } };
    if (method === 'crm.stagehistory.list') {
      if (!body.filter.OWNER_ID) return { result: { items: [moved] }, total: 1 };
      assert.deepEqual(body.select, REFUSAL_FIELDS);
      return { result: { items: rows }, total: rows.length };
    }
    if (method === 'crm.deal.userfield.list') return { result: [{ LIST: [] }] };
    if (method === 'tasks.task.list') return { result: { tasks: [] } };
    if (['crm.activity.list','crm.timeline.comment.list','imopenlines.crm.chat.get'].includes(method)) return { result: [] };
    throw new Error(method);
  } };
  const queue = { async enqueue(job) {
    const created = !jobs.has(job.requestKey);
    if (created) jobs.set(job.requestKey, job); else assert.deepEqual(job, jobs.get(job.requestKey));
    return { created };
  } };
  return { bitrix, queue, jobs, calls, enabledAt, transferCache };
}

test('архивный отказ и смена его вида без выхода в работу не запускают ни один путь разбора', async () => {
  for (const rows of [[moved, old, created], [moved, fresh, old, created]]) {
    const f = fixture(rows), client = f.bitrix;
    assert.equal(await readCurrentTransition(client, 42), null);
    assert.equal(await currentLossDate(client, 42), null);
    assert.equal((await resolveCurrentTransition({ client, dealId: 42, loseDate: moved.CREATED_TIME })).status, 'obsolete');
    assert.equal((await collectDeal({ client, dealId: 42, requireCurrentHistory: true }))._status, 'obsolete_transition');
    assert.equal(f.calls.includes('crm.activity.list'), false);
    assert.equal((await pollPilotRefusals(f)).ignored, 1);
    assert.equal((await pollPilotRefusals(f)).ignored, 1);
    assert.equal(f.jobs.size, 0);
  }
});

test('прямой отказ, выход с паузы в отказ и перенос из активной стадии разбираются как новые', () => {
  const direct = { ...moved, TYPE_ID: 3 };
  for (const stage of ['C23:EXECUTING', 'C23:UC_F0XO84']) {
    assert.equal(refusalOrigin([direct, { ...active, CATEGORY_ID: 23, STAGE_ID: stage }, old]), direct);
  }
  assert.equal(refusalOrigin([moved, active, old, created]), moved);
  assert.equal(refusalOrigin([moved, fresh, active, old, created]), fresh);
});

test('окно перекладки включает ровно 5 минут и считается от первого отказа, а не от смены причины', () => {
  const boundary = { ...old, CREATED_TIME: '2026-12-10T03:28:29Z' };
  assert.equal(refusalOrigin([moved, fresh, boundary, created]), boundary);
  assert.equal(refusalOrigin([moved, fresh, { ...boundary, CREATED_TIME: '2026-12-10T03:28:28Z' }, created]), null);
  assert.equal(refusalOrigin([{ ...moved, TYPE_ID: undefined }, old, created]), null);
});

test('перенос свежего отказа обрабатывается один раз по исходному ключу, в том числе после рестарта', async () => {
  const f = fixture([moved, fresh, active, old, created]);
  assert.deepEqual(await readCurrentTransition(f.bitrix, 42), { historyId: '104', loseDate: effective });
  assert.equal((await pollPilotRefusals(f)).queued, 1);
  const before = f.calls.length;
  assert.equal((await pollPilotRefusals(f)).alreadyQueued, 1);
  assert.equal(f.calls.length, before + 1);
  assert.equal((await pollPilotRefusals({ ...f, transferCache: new Map() })).alreadyQueued, 1);
  assert.equal(f.jobs.size, 1);
  assert.equal(f.jobs.get('bitrix24:deal-stage-history:104').loseDate, effective);
  assert.equal((await pollPilotRefusals({ ...f, enabledAt: '2026-12-10T03:32:00Z' })).ignored, 1);
  assert.equal((await pollPilotRefusals({ ...f, findKnown: async () => new Set(['bitrix24:deal-stage-history:105']) })).alreadyQueued, 1);
});

test('при неясном результате записи очереди перенос не кешируется', async () => {
  const f = fixture([moved, fresh, active]);
  await assert.rejects(pollPilotRefusals({ ...f, queue: { async enqueue() { throw Error('COMMIT'); } } }), /COMMIT/);
  assert.equal((await pollPilotRefusals(f)).queued, 1);
});

test('дата и исходная стадия едины для сбора, ожидания записи и повторов, история остаётся полной', async () => {
  const history = [moved, fresh, active, old, created], client = fixture(history).bitrix;
  assert.equal(await currentLossDate(client, 42), fresh.CREATED_TIME);
  assert.deepEqual(await resolveCurrentTransition({ client, dealId: 42, loseDate: effective }), { status: 'current', stageHistoryId: '104' });
  const waits = [];
  const collected = await collectDeal({ client, dealId: 42, expectedLoseDate: effective, expectedHistoryId: '104',
    requireCurrentHistory: true, now: Date.parse(moved.CREATED_TIME), wait: async ms => waits.push(ms) });
  assert.equal(collected._status, 'pending_normalization');
  assert.equal(waits[0], 158000);
  assert.equal(collected.refusal_history_id, '104');
  assert.equal(collected.deal_data.lose_date, fresh.CREATED_TIME);
  assert.equal(collected.deal_data.previous_stage_name, 'На расчет');
  assert.equal(collected.deal_data.stage_id, 'C23:LOSE');
  assert.deepEqual(collected.stage_history, history);
  assert.equal((await collectDeal({ client, dealId: 42, expectedLoseDate: moved.CREATED_TIME, expectedHistoryId: '105' }))._status, 'obsolete_transition');
});

test('неясная граница или неполная история переноса не создаёт задание и проверяется снова', async () => {
  for (const rows of [[moved], [moved, { ...fresh, STAGE_SEMANTIC_ID: null }],
    [moved, fresh, { ...active, CREATED_TIME: fresh.CREATED_TIME }], [moved, fresh, { ...active, ID: fresh.ID }]]) {
    const f = fixture(rows);
    assert.equal((await pollPilotRefusals(f)).status, 'partial');
    assert.equal(f.jobs.size, 0);
    assert.equal(f.transferCache.size, 0);
  }
  assert.throws(() => refusalOrigin([moved, fresh], { hasMore: true }));
});
