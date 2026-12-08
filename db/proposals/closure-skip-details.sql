-- Метка исключённого технического обращения, без записи фиктивного вердикта.
-- Совместимо с предыдущим релизом; существующие записи и права не меняются.
ALTER TABLE public.lost_processing_jobs ADD COLUMN IF NOT EXISTS skip_details jsonb;
COMMENT ON COLUMN public.lost_processing_jobs.skip_details IS
  'Причина исключения из оценки отказов, версия правил, ссылки на сохранённые доказательства и известный расход токенов';
