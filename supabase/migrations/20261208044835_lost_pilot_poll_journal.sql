-- Закрытый журнал приёма новых отказов. Только идентификаторы, счётчики и коды.
CREATE TABLE public.lost_pilot_poll_runs (
  id uuid PRIMARY KEY,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','ok','partial','error')),
  seen integer NOT NULL DEFAULT 0 CHECK (seen >= 0),
  queued integer NOT NULL DEFAULT 0 CHECK (queued >= 0),
  already_queued integer NOT NULL DEFAULT 0 CHECK (already_queued >= 0),
  ignored integer NOT NULL DEFAULT 0 CHECK (ignored >= 0),
  issues jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(issues)='array'),
  failure_code text,
  duration_ms bigint CHECK (duration_ms >= 0),
  CHECK ((status='running') = (finished_at IS NULL))
);
CREATE INDEX lost_pilot_poll_started ON public.lost_pilot_poll_runs (started_at DESC);
ALTER TABLE public.lost_pilot_poll_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.lost_pilot_poll_runs FROM PUBLIC, anon, authenticated;
