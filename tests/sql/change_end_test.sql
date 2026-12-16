-- once supabase/schema.sql ran again, nobody is asked to confirm them: cancelled, with nothing left to push
do $$
declare
  r public.workflow_requests := (select x from public.workflow_requests x where key = 'change:entries:2031:app:1');
begin
  if r.status <> 'cancelled' or r.decided_at is null or r.result_pushed_at is null then
    raise exception 'a waiting 変更の回覧 was not ended: %', row_to_json(r);
  end if;
  if not exists (select 1 from public.workflow_events where request_id = r.id and action = 'cancelled') then
    raise exception 'the end of a 変更の回覧 is not in its history';
  end if;
end $$;
delete from public.workflow_requests where key = 'change:entries:2031:app:1';
