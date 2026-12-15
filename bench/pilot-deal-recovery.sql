-- Состояние последних переходов в отказ за 7 дней, в том числе после
-- автоматических и ручных повторов. Только чтение, для закрытой БД проекта.
-- Никаких текстов сообщений, расшифровок или ссылок на записи.
with transitions as (
  select j.id, j.deal_id, j.lose_date, j.created_at,
         dense_rank() over (partition by j.deal_id order by j.lose_date desc) as recency,
         split_part(j.request_key, ':', 3) as history_id
  from public.lost_processing_jobs j
  where j.trigger_type = 'live' and not j.silent
    and j.request_key ~ '^bitrix24:deal-stage-history:[1-9][0-9]{0,29}$'
    and j.lose_date >= now() - interval '7 days'
), latest as (
  select t.deal_id, t.history_id, t.lose_date, j.id, j.trigger_type, j.status,
         j.last_error, j.skip_details, j.comment_attempted_at, j.notify_state, j.updated_at,
         row_number() over (partition by t.id order by j.created_at desc, j.id) as position
  from transitions t
  join public.lost_processing_jobs j on j.deal_id=t.deal_id and j.lose_date=t.lose_date
  left join public.lost_audio_wait w on w.deal_id=j.deal_id and w.lose_date=j.lose_date
  where t.recency=1 and (j.id=t.id or (j.created_at >= t.created_at and not j.silent and (
    (j.trigger_type in ('nightly','manual') and j.origin_stage_history_id=t.history_id)
    or (j.trigger_type='audio_wait' and w.origin_stage_history_id=t.history_id)
  )))
)
select j.deal_id, j.history_id, j.lose_date at time zone 'Asia/Novosibirsk' as refused_local,
  j.trigger_type, j.status, j.updated_at at time zone 'Asia/Novosibirsk' as updated_local,
  case
    when j.status <> 'done' then j.status
    when j.skip_details->>'reason' is not null then 'excluded'
    when a.pipeline_error is not null then 'pipeline_error'
    when a.ai_verdict is not null then 'verdict'
    when w.state='waiting' then 'waiting_audio'
    else 'check_history'
  end as outcome,
  j.skip_details->>'reason' as excluded_reason, a.ai_verdict,
  coalesce(a.pipeline_error, j.last_error) as error_reason,
  a.ai_judge_json->>'pilot_retry_kind' as retry_kind,
  j.notify_state, a.ai_judge_json#>'{pilot_notification,delivered}' as delivered,
  (j.comment_attempted_at is not null) as attempted_comment
from latest j
left join public.lost_deal_analyses a on a.pipeline_operation_id=j.id
left join public.lost_audio_wait w on w.deal_id=j.deal_id and w.lose_date=j.lose_date
  and w.origin_stage_history_id=j.history_id
where j.position=1
order by j.lose_date desc,j.deal_id;
