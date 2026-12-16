-- 変更の回覧 still waiting from before 2026-12-17 (run before supabase/schema.sql runs again)
insert into public.workflow_requests (type_key, key, title, body, approvers, status)
  values ('change', 'change:entries:2031:app:1', '個人の入金・立替の記録が変わりました', '追加：…',
          (select coalesce(array_agg(id), '{}') from public.members where active), 'open');
