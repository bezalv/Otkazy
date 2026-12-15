import { pgDecide } from '../rules/pipeline-gate.mjs';

// pgDecide сохраняет только безопасное описание. Решение о повторе принимаем
// по признакам адаптеров до потери retryable, без поиска фраз в ошибке.
export function decideWithRetry(state) {
  const gate = pgDecide(state);
  if (gate.kind !== 'recognition') return gate;
  const failures = Object.values(state.recognition).flat().filter(item => item && !item.unsupported);
  return failures.length && failures.every(item => item.retryable === true
    && !['activity_id','parse_url','resolve_url'].includes(item.step))
    ? {...gate,retryable:true} : gate;
}

export function retryKind(outcome) {
  if (outcome?.status === 'blocked' && outcome.pipelineGate?.kind === 'recognition'
      && outcome.pipelineGate.retryable === true) return 'recognition';
  if (outcome?.status === 'error') {
    if (outcome.collection?._status === 'error' && outcome.collection.retryable === true) return 'bitrix';
    if (outcome.analysis?.pipeline_error && outcome.analysis.retryable === true) return 'model';
  }
  return null;
}
