import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { startSttService } from './stt/child.mjs';
import { createWorkerDependencies } from './worker/dependencies.mjs';
import { runNightlyCycle } from './retry/coordinator.mjs';
import { checkRuntime } from './server.mjs';
import { pollPilotRefusals } from './pilot/live-poll.mjs';
import { validateLiveConfig } from './live/index.mjs';
import { createPilotPollStore } from './pilot/poll-store.mjs';
import { pollErrorCode } from './pilot/poll-diagnostics.mjs';

/** Явная подготовка runtime. Не подключается к БД и не запускает расписания. */
export async function prepareRuntime({ pool, bitrixBaseUrl, polzaKey, bitrixLimiter, deliveryMode = 'production', pilotEnabledAt = null, fetchImpl = globalThis.fetch,
  startStt = startSttService, checkTools = checkRuntime, makeDependencies = createWorkerDependencies,
  loadText = path => readFile(path, 'utf8'), onDiagnostic = () => {} }) {
  const [judgePrompt, writerPrompt] = await Promise.all([
    loadText(new URL('../prompts/judge.md', import.meta.url)),
    loadText(new URL('../prompts/writer.md', import.meta.url)),
  ]);
  if (!judgePrompt?.trim() || !writerPrompt?.trim()) throw new Error('Промпты приложения не подготовлены');
  if (!(await checkTools()).ok) throw new Error('Аудиоинструменты или версия Node недоступны');
  const stt = await startStt({ polzaKey });
  try {
    if (typeof stt.healthy !== 'function' || typeof stt.close !== 'function') throw new Error('Не задан контроль сервиса распознавания');
    const dependencies = makeDependencies({ pool, bitrixBaseUrl, polzaKey,
      sttUrl: stt.address, sttKey: stt.key, tempRoot: stt.tempRoot, judgePrompt, writerPrompt, fetchImpl, bitrixLimiter, deliveryMode, pilotEnabledAt });
    const active = new Set();
    const pollStore = createPilotPollStore(pool);
    const transferCache = new Map();
    const diagnostic = value => { try { onDiagnostic(value); } catch { /* только наблюдение */ } };
    let closing = false;
    let drainPromise;
    function run(action) {
      if (closing) return Promise.reject(new Error('Приложение завершает работу'));
      const promise = (async () => {
        if (!await stt.healthy()) return { status: 'stt_unavailable' };
        return action();
      })();
      active.add(promise);
      promise.finally(() => active.delete(promise)).catch(() => {});
      return promise;
    }
    return {
      tick: () => run(async () => {
        if (pilotEnabledAt) await validateLiveConfig(pool,pilotEnabledAt);
        return dependencies.pump.tick();
      }),
      pollPilot: () => {
        if (deliveryMode !== 'pilot65' || !pilotEnabledAt) throw new Error('Пилот не включён');
        return run(async () => {
          await validateLiveConfig(pool,pilotEnabledAt);
          const id = await pollStore.start(), started = Date.now();
          try {
            const result = await pollPilotRefusals({bitrix:dependencies.bitrix,queue:dependencies.queue,
              enabledAt:pilotEnabledAt,findKnown:pollStore.findKnown,transferCache,
              onIssue:issue => pollStore.issue(id,issue)});
            await pollStore.finish(id,result,Date.now()-started);
            diagnostic({event:'pilot_poll_completed',run_id:id,...result,errors:result.errors.slice(0,20)});
            return result;
          } catch (error) {
            await pollStore.fail(id,error,Date.now()-started);
            diagnostic({event:'pilot_poll_failed',run_id:id,code:pollErrorCode(error)});
            throw error;
          }
        });
      },
      nightly: nowMs => run(async () => {
        if (deliveryMode !== 'pilot65') return runNightlyCycle({ pool, queue: dependencies.queue, bitrix: dependencies.bitrix, nowMs });
        await validateLiveConfig(pool, pilotEnabledAt);
        const result = await dependencies.queue.enqueueDuePilotRetry();
        if (result.created) diagnostic({event:'pilot_retry_enqueued',deal_id:result.deal_id,request_key:result.request_key});
        return result;
      }),
      async close({ graceMs = 25000 } = {}) {
        if (!Number.isSafeInteger(graceMs) || graceMs < 1 || graceMs > 300000) throw new TypeError('Некорректный срок завершения');
        if (!drainPromise) {
          closing = true;
          drainPromise = (async () => { await Promise.allSettled([...active]); await stt.close(); })();
          // После таймаута процесс может завершиться позже, в том числе с ошибкой очистки.
          drainPromise.catch(() => {});
        }
        const timer = new AbortController();
        try {
          return await Promise.race([
            drainPromise.then(() => ({ status: 'drained' })),
            delay(graceMs, undefined, { signal: timer.signal }).then(() => ({ status: 'timeout' })),
          ]);
        } finally { timer.abort(); }
      },
    };
  } catch (error) {
    await stt.close();
    throw error;
  }
}
