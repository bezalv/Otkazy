import { randomUUID } from 'node:crypto';
import { pollErrorCode } from './poll-diagnostics.mjs';

export function createPilotPollStore(pool) {
  return {
    async findKnown(events) {
      if (!events.length) return new Set();
      const byKey = new Map(events.map(event => [event.requestKey, event]));
      const { rows } = await pool.query(`SELECT request_key, deal_id, lose_date
        FROM public.lost_processing_jobs WHERE request_key=ANY($1::text[])`, [[...byKey.keys()]]);
      for (const row of rows) {
        const event = byKey.get(row.request_key);
        if (!event || Number(row.deal_id) !== event.dealId || new Date(row.lose_date).toISOString() !== event.loseDate) {
          throw new Error('Не подтверждены сохранённые переходы');
        }
      }
      return new Set(rows.map(row => row.request_key));
    },
    async start() {
      const id = randomUUID();
      await pool.query('INSERT INTO public.lost_pilot_poll_runs (id) VALUES ($1)', [id]);
      return id;
    },
    async issue(id, issue) {
      await pool.query(`UPDATE public.lost_pilot_poll_runs SET issues=issues || $2::jsonb WHERE id=$1`,
        [id, JSON.stringify([issue])]);
    },
    async finish(id, summary, durationMs) {
      await pool.query(`UPDATE public.lost_pilot_poll_runs
        SET finished_at=clock_timestamp(),status=$2,seen=$3,queued=$4,already_queued=$5,ignored=$6,duration_ms=$7
        WHERE id=$1`, [id, summary.status, summary.seen, summary.queued, summary.alreadyQueued, summary.ignored, durationMs]);
    },
    async fail(id, error, durationMs) {
      await pool.query(`UPDATE public.lost_pilot_poll_runs
        SET finished_at=clock_timestamp(),status='error',failure_code=$2,duration_ms=$3 WHERE id=$1`,
        [id, pollErrorCode(error), durationMs]);
    },
  };
}
