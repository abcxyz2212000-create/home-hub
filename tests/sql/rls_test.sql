-- Access control, stamps and change history on a new project. Every failed check raises an exception.
\set ON_ERROR_STOP on

-- switch the logged-in user (email = null: no login, e.g. the Supabase MCP / SQL editor)
create function pg_temp.login(p_email text) returns void language sql as $$
  select set_config('request.jwt.claim.sub', coalesce(md5(p_email)::uuid::text, ''), false),
         set_config('request.jwt.claims', case when p_email is null then '' else
           json_build_object('sub', md5(p_email)::uuid, 'email', p_email)::text end, false);
$$;

insert into public.members (name, email, role, active) values
  ('共通（管理者）', 'owner@example.com', 'admin', true),
  ('佐藤 春子', 'member@example.com', 'member', true),
  ('退会者', 'old@example.com', 'member', false),
  ('子ども', null, 'member', true);
insert into storage.objects (bucket_id, name, metadata) values ('item-photos', 'x/a.jpg', '{"size": 1234}');

-- 台帳 and 家事 are written by administrators (2026-11-04); members read them; who created it is recorded
set role authenticated;
select pg_temp.login('owner@example.com');
insert into public.accounts (name, account_no, last4, holder_id)
  select '生活費口座', '0001234', '1234', id from public.members where name = '子ども';
select pg_temp.login('member@example.com');
do $$ begin
  if (select count(*) from public.accounts) <> 1 then raise exception 'member cannot read accounts'; end if;
  if (select created_by from public.accounts) is distinct from (select id from public.members where name = '共通（管理者）') then
    raise exception 'created_by not stamped';
  end if;
  begin insert into public.accounts (name) values ('メンバーの口座'); raise exception 'member added an account';
  exception when insufficient_privilege then null; end;
  begin insert into public.chores (name) values ('メンバーの家事'); raise exception 'member added a chore';
  exception when insufficient_privilege then null; end;
  update public.accounts set memo = 'メンバーの変更';
  delete from public.accounts;
  if (select count(*) from public.accounts where memo is null) <> 1 then raise exception 'member changed or deleted an account'; end if;
  if (select count(*) from public.members) <> 4 then raise exception 'member cannot read the user master'; end if;
  if (select count(*) from storage.objects) <> 1 then raise exception 'member cannot read photos'; end if;
  if ((public.usage_stats() ->> 'storage_bytes')::bigint) <> 1234 then raise exception 'usage_stats wrong'; end if;
  if not public.is_member() or public.is_admin() then raise exception 'member role detection wrong'; end if;
end $$;

-- a member cannot change the user master or the administrator settings
do $$ begin
  begin insert into public.members (name) values ('勝手に追加'); raise exception 'member added a member';
  exception when insufficient_privilege then null; end;
  update public.members set role = 'admin' where name = '佐藤 春子';
  if (select role from public.members where name = '佐藤 春子') <> 'member' then raise exception 'member promoted self'; end if;
  begin insert into public.settings (key, value) values ('shortcuts', '[]'); raise exception 'member changed shortcuts';
  exception when insufficient_privilege then null; end;
  insert into public.settings (key, value) values ('last_backup_at', '"2026-11-01T00:00:00Z"');
end $$;

-- history: changes are recorded with the actor; the full account number is masked; no-op updates are skipped
select pg_temp.login('owner@example.com');
update public.accounts set bank_code = '0036', account_no = '0005678', last4 = '5678';
update public.accounts set bank_code = '0036';
select pg_temp.login('member@example.com');
do $$
declare
  h public.audit_log;
begin
  if (select count(*) from public.audit_log where table_name = 'accounts') <> 2 then raise exception 'history count wrong'; end if;
  select * into h from public.audit_log where action = 'update';
  if h.actor_name <> '共通（管理者）' or h.record_name <> '生活費口座' then raise exception 'history actor/record wrong'; end if;
  if h.changes <> '{"bank_code": [null, "0036"], "account_no": ["●●●1234", "●●●5678"]}'::jsonb then
    raise exception 'history changes wrong: %', h.changes;
  end if;
  if h.changes::text like '%0005678%' or h.changes::text like '%0001234%' then raise exception 'full account number leaked into history'; end if;
  begin insert into public.audit_log (table_name, record_id, action, actor_name) values ('accounts', gen_random_uuid(), 'insert', 'x');
    raise exception 'member wrote history';
  exception when insufficient_privilege then null; end;
  begin update public.audit_log set actor_name = 'x'; raise exception 'member edited history';
  exception when insufficient_privilege then null; end;
  begin delete from public.audit_log; raise exception 'member deleted history';
  exception when insufficient_privilege then null; end;
end $$;

-- photos are recorded on the item
select pg_temp.login('owner@example.com');
insert into public.items (id, name) values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '冷蔵庫');
insert into public.item_photos (item_id, path, thumb_path) values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'p.jpg', 'p_t.jpg');
do $$ begin
  if (select count(*) from public.audit_log where table_name = 'items' and record_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and action = 'photo_insert') <> 1 then
    raise exception 'photo not recorded on the item';
  end if;
end $$;

-- an administrator: updated_by changes, created_by stays; settings and user master are writable
select pg_temp.login('owner@example.com');
update public.accounts set purpose = '生活費';
do $$ begin
  if (select updated_by from public.accounts) is distinct from (select id from public.members where name = '共通（管理者）') then raise exception 'updated_by wrong'; end if;
  if (select created_by from public.accounts) is distinct from (select id from public.members where name = '共通（管理者）') then raise exception 'created_by changed'; end if;
  if not public.is_admin() then raise exception 'admin not detected'; end if;
end $$;
insert into public.settings (key, value) values ('shortcuts', '[]');
insert into public.members (name) values ('祖母');

-- at least one active administrator with a login must remain
do $$ begin
  begin update public.members set role = 'member' where email = 'owner@example.com'; raise exception 'last admin demoted';
  exception when sqlstate 'HH001' then null; end;
  begin update public.members set active = false where email = 'owner@example.com'; raise exception 'last admin deactivated';
  exception when sqlstate 'HH001' then null; end;
end $$;
update public.members set role = 'admin' where name = '佐藤 春子';
update public.members set role = 'member' where email = 'owner@example.com';
do $$ begin
  if (select role from public.members where email = 'owner@example.com') <> 'member' then raise exception 'demotion with another admin failed'; end if;
end $$;
select pg_temp.login('member@example.com');
update public.members set role = 'admin' where email = 'owner@example.com';
select pg_temp.login('owner@example.com');

-- deleting a member clears holder links and is recorded
delete from public.members where name = '子ども';
do $$ begin
  if (select holder_id from public.accounts) is not null then raise exception 'holder link not cleared'; end if;
  if (select count(*) from public.audit_log where table_name = 'members' and action = 'delete' and record_name = '子ども') <> 1 then
    raise exception 'member deletion not recorded';
  end if;
end $$;

-- invalid values are rejected
do $$ begin
  begin insert into public.cards (name, last4) values ('x', '12345'); raise exception 'last4 accepted 5 digits';
  exception when check_violation then null; end;
  begin insert into public.items (name, manual_url) values ('x', 'javascript:alert(1)'); raise exception 'bad url accepted';
  exception when check_violation then null; end;
  insert into public.cards (name) values ('支払確認用カード');
  begin insert into public.contracts (name, pay_card_id, pay_account_id)
    select 'x', c.id, a.id from public.cards c, public.accounts a limit 1;
    raise exception 'two payment methods accepted';
  exception when check_violation then null; end;
  begin insert into public.accounts (name, bank_code) values ('x', '36'); raise exception 'short bank_code accepted';
  exception when check_violation then null; end;
  begin insert into public.accounts (name, branch_code) values ('x', '2250'); raise exception 'long branch_code accepted';
  exception when check_violation then null; end;
  begin insert into public.accounts (name, account_no) values ('x', '123-4567'); raise exception 'non-digit account_no accepted';
  exception when check_violation then null; end;
  begin insert into public.members (name, email) values ('大文字', 'Upper@Example.com'); raise exception 'uppercase email accepted';
  exception when check_violation then null; end;
end $$;

-- inactive members and other logged-in users see nothing and cannot write
do $$
declare
  e text;
begin
  foreach e in array array['old@example.com', 'stranger@example.com'] loop
    perform pg_temp.login(e);
    if (select count(*) from public.accounts) <> 0 then raise exception '% can read accounts', e; end if;
    if (select count(*) from public.members) <> 0 then raise exception '% can read the user master', e; end if;
    if (select count(*) from public.audit_log) <> 0 then raise exception '% can read the history', e; end if;
    if (select count(*) from storage.objects) <> 0 then raise exception '% can read photos', e; end if;
    begin insert into public.accounts (name) values ('hack'); raise exception '% can insert', e;
    exception when insufficient_privilege then null; end;
    begin perform public.usage_stats(); raise exception '% can call usage_stats', e;
    exception when insufficient_privilege then null; end;
  end loop;
end $$;

-- internal tables are not readable through the API role
select pg_temp.login('owner@example.com');
do $$ begin
  begin perform * from public.notification_log; raise exception 'notification_log readable';
  exception when insufficient_privilege then null; end;
end $$;

-- shared account: administrators record rules and deposits; a member only their own one-off items (立替)
reset role;
insert into public.members (name, email, role, active) values ('立替する人', 'adv@example.com', 'member', true), ('見るだけの人', 'view@example.com', 'member', true);
set role authenticated;
select pg_temp.login('owner@example.com');
insert into public.shared_rules (member_id, label, amount, start_ym)
  select id, '基本', 80000, '2026-01' from public.members where name = '佐藤 春子';
insert into public.shared_entries (member_id, ym, kind, label, amount)
  select id, '2026-02', 'deposit', '入金', 150000 from public.members where name = '佐藤 春子';
insert into public.shared_entries (member_id, ym, kind, label, amount)
  select id, '2026-02', 'charge', '管理費', -3000 from public.members where name = '祖母';
do $$ begin
  insert into public.shared_entries (member_id, ym, kind, label, amount) select id, '2026-02', 'adjust', '調整', -100 from public.members where name = '佐藤 春子';
  insert into public.shared_entries (member_id, ym, kind, label, amount) select id, '2026-02', 'adjust', '調整', 100 from public.members where name = '祖母';
  begin insert into public.shared_entries (member_id, ym, kind, label, amount) select id, '2026-02', 'deposit', '入金', -1 from public.members where name = '祖母';
    raise exception 'negative deposit accepted'; exception when check_violation then null; end;
  begin insert into public.shared_entries (member_id, ym, kind, label, amount) select id, '2026-02', 'other', 'x', 1 from public.members where name = '祖母';
    raise exception 'unknown kind accepted'; exception when check_violation then null; end;
  delete from public.shared_entries where kind = 'adjust';
  begin insert into public.budget_years (year, category_ratios) values (2099, '{}'::jsonb);
    raise exception 'category_ratios accepted an object'; exception when check_violation then null; end;
end $$;
select pg_temp.login('adv@example.com');
insert into public.shared_entries (member_id, ym, kind, label, amount)
  select id, '2026-03', 'charge', '立替', -2500 from public.members where name = '立替する人';
do $$ begin
  if (select count(*) from public.shared_rules) <> 1 or (select count(*) from public.shared_entries) <> 3 then
    raise exception 'member cannot read or record the shared account';
  end if;
  if (select record_name from public.audit_log where table_name = 'shared_rules' and action = 'insert') <> '基本' then
    raise exception 'shared rule history has no label';
  end if;
  -- own one-off items can be changed and deleted
  update public.shared_entries set amount = -2600 where label = '立替';
  if (select amount from public.shared_entries where label = '立替') <> -2600 then raise exception 'member cannot change own item'; end if;
  -- not deposits, not other people's records, not manual recurring items
  begin insert into public.shared_entries (member_id, ym, kind, label, amount) select id, '2026-03', 'deposit', '入金', 1 from public.members where name = '立替する人';
    raise exception 'member recorded a deposit'; exception when insufficient_privilege then null; end;
  begin insert into public.shared_entries (member_id, ym, kind, label, amount) select id, '2026-03', 'charge', '立替', -1 from public.members where name = '祖母';
    raise exception 'member recorded for someone else'; exception when insufficient_privilege then null; end;
  begin insert into public.shared_entries (member_id, ym, kind, label, amount) select id, '2026-03', 'adjust', '調整', -1 from public.members where name = '立替する人';
    raise exception 'member recorded an adjustment'; exception when insufficient_privilege then null; end;
  update public.shared_entries set amount = -1 where label = '管理費';
  delete from public.shared_entries where label = '管理費';
  update public.shared_entries set amount = 1 where kind = 'deposit';
  if (select amount from public.shared_entries where label = '管理費') <> -3000 or (select amount from public.shared_entries where kind = 'deposit') <> 150000 then
    raise exception 'member changed a record that is not theirs';
  end if;
  begin update public.shared_entries set member_id = (select id from public.members where name = '祖母') where label = '立替';
    raise exception 'member moved own item to someone else'; exception when insufficient_privilege then null; end;
  begin insert into public.shared_rules (member_id, label, amount, start_ym) select id, 'x', 1, '2026-05' from public.members limit 1;
    raise exception 'member added a recurring item'; exception when insufficient_privilege then null; end;
  update public.shared_rules set amount = 1;
  delete from public.shared_rules;
  if (select amount from public.shared_rules) <> 80000 then raise exception 'member changed a recurring item'; end if;
  delete from public.shared_entries where label = '立替';
  if (select count(*) from public.shared_entries) <> 2 then raise exception 'member cannot delete own item'; end if;
end $$;
select pg_temp.login('owner@example.com');
do $$ begin
  begin insert into public.shared_entries (member_id, ym, kind, label, amount) select id, '2026-02', 'deposit', '入金', -1 from public.members limit 1;
    raise exception 'negative deposit accepted'; exception when check_violation then null; end;
  begin insert into public.shared_entries (member_id, ym, kind, label, amount) select id, '2026-13', 'charge', 'x', 1 from public.members limit 1;
    raise exception 'bad month accepted'; exception when check_violation then null; end;
  begin insert into public.shared_rules (member_id, label, amount, start_ym, end_ym) select id, 'x', 1, '2026-05', '2026-04' from public.members limit 1;
    raise exception 'end before start accepted'; exception when check_violation then null; end;
  begin insert into public.shared_rules (member_id, label, amount, start_ym) select id, 'x', 0, '2026-05' from public.members limit 1;
    raise exception 'zero amount accepted'; exception when check_violation then null; end;
end $$;
-- account balances: administrators import, everyone reads
select pg_temp.login('owner@example.com');
insert into public.account_balances (account_id, date, balance) select id, '2026-10-23', 26130 from public.accounts limit 1;
select pg_temp.login('adv@example.com');
do $$ begin
  if (select count(*) from public.account_balances) <> 1 then raise exception 'member cannot read balances'; end if;
  begin insert into public.account_balances (account_id, date, balance) select id, '2026-10-24', 1 from public.accounts limit 1;
    raise exception 'member imported a balance'; exception when insufficient_privilege then null; end;
end $$;
select pg_temp.login('owner@example.com');
delete from public.account_balances;

-- budget: administrators set it, everyone reads
select pg_temp.login('owner@example.com');
insert into public.budgets (year, category, monthly, memo) values (2027, '住宅', 93550, '更新料を按分');
insert into public.budget_years (year, savings_monthly, ratio) values (2027, 100000, '{"a": 57, "b": 43}');
select pg_temp.login('adv@example.com');
do $$ begin
  if (select count(*) from public.budgets) <> 1 or (select count(*) from public.budget_years) <> 1 then raise exception 'member cannot read the budget'; end if;
  begin insert into public.budgets (year, category, monthly) values (2027, '食費', 1);
    raise exception 'member set a budget'; exception when insufficient_privilege then null; end;
  update public.budget_years set savings_monthly = 0;
  if (select savings_monthly from public.budget_years) <> 100000 then raise exception 'member changed the savings target'; end if;
end $$;
select pg_temp.login('owner@example.com');
do $$ begin
  begin insert into public.budgets (year, category, monthly) values (2027, '住宅', 1);
    raise exception 'duplicate category accepted'; exception when unique_violation then null; end;
  begin insert into public.budgets (year, category, monthly) values (2027, '食費', -1);
    raise exception 'negative budget accepted'; exception when check_violation then null; end;
  begin insert into public.budget_years (year, ratio) values (2028, '[1]');
    raise exception 'ratio must be an object'; exception when check_violation then null; end;
  begin insert into public.budget_years (year, income_monthly) values (2029, -1);
    raise exception 'negative income accepted'; exception when check_violation then null; end;
end $$;
delete from public.budgets;
delete from public.budget_years;
-- budget evidence: administrators add files, everyone reads
insert into public.budget_attachments (year, path, name, content_type, bytes) values (2026, 'budget/2026/a.pdf', 'a.pdf', 'application/pdf', 1000);
insert into storage.objects (bucket_id, name) values ('evidence', 'budget/2026/a.pdf');
select pg_temp.login('adv@example.com');
do $$ begin
  if (select count(*) from public.budget_attachments) <> 1 then raise exception 'member cannot read evidence'; end if;
  if (select count(*) from storage.objects where bucket_id = 'evidence') <> 1 then raise exception 'member cannot read the evidence file'; end if;
  begin insert into public.budget_attachments (year, path, name, content_type) values (2026, 'budget/2026/b.pdf', 'b.pdf', 'application/pdf');
    raise exception 'member added evidence'; exception when insufficient_privilege then null; end;
  begin insert into storage.objects (bucket_id, name) values ('evidence', 'budget/2026/b.pdf');
    raise exception 'member uploaded evidence'; exception when insufficient_privilege then null; end;
end $$;
select pg_temp.login('owner@example.com');
do $$ begin
  begin insert into public.budget_attachments (year, path, name, content_type) values (2026, 'budget/2026/c.exe', 'c.exe', 'application/x-msdownload');
    raise exception 'other file types accepted'; exception when check_violation then null; end;
end $$;
delete from storage.objects where bucket_id = 'evidence';
delete from public.budget_attachments;
do $$ begin
  begin update public.members set birth_year = 1800; raise exception 'birth year 1800 accepted'; exception when check_violation then null; end;
end $$;

-- each person sets only their own notification hour
select pg_temp.login('adv@example.com');
select public.set_my_notify_hour(21);
do $$ begin
  if (select notify_hour from public.members where name = '立替する人') <> 21 then raise exception 'own notify hour not set'; end if;
  if (select count(*) from public.members where notify_hour is not null) <> 1 then raise exception 'someone else''s hour changed'; end if;
  begin perform public.set_my_notify_hour(24); raise exception 'hour 24 accepted'; exception when invalid_parameter_value then null; end;
end $$;

-- 立替 by date with a receipt, deposit reports: a member writes only their own
select pg_temp.login('adv@example.com');
insert into public.shared_entries (member_id, ym, kind, label, amount, paid_on)
  select id, '2026-04', 'charge', '立替', -1500, '2026-04-12' from public.members where name = '立替する人';
insert into public.shared_attachments (entry_id, path, thumb_path)
  select id, 'receipts/a.jpg', 'receipts/a_t.jpg' from public.shared_entries where paid_on = '2026-04-12';
insert into public.deposit_reports (member_id, paid_on, amount) select id, '2026-04-25', 80000 from public.members where name = '立替する人';
insert into public.shared_attachments (report_id, path, thumb_path) select id, 'reports/a.jpg', 'reports/a_t.jpg' from public.deposit_reports;
do $$ begin
  if (select count(*) from public.shared_attachments) <> 2 then raise exception 'member cannot attach to own records'; end if;
  if (select created_by from public.deposit_reports) is null then raise exception 'deposit report not stamped'; end if;
  begin insert into public.deposit_reports (member_id, paid_on, amount) select id, '2026-04-25', 1 from public.members where name = '祖母';
    raise exception 'member reported for someone else'; exception when insufficient_privilege then null; end;
  begin insert into public.shared_attachments (entry_id, path, thumb_path) select id, 'x.jpg', 'x_t.jpg' from public.shared_entries where label = '管理費';
    raise exception 'member attached to someone else''s item'; exception when insufficient_privilege then null; end;
  begin insert into public.deposit_reports (member_id, paid_on, amount) select id, '2026-04-25', 0 from public.members where name = '立替する人';
    raise exception 'zero report accepted'; exception when check_violation then null; end;
  begin insert into public.shared_attachments (path, thumb_path) values ('y.jpg', 'y_t.jpg');
    raise exception 'attachment without a record accepted'; exception when check_violation or insufficient_privilege then null; end;
end $$;
select pg_temp.login('view@example.com');
do $$ begin
  if (select count(*) from public.deposit_reports) <> 1 or (select count(*) from public.shared_attachments) <> 2 then raise exception 'others cannot see reports'; end if;
  delete from public.deposit_reports;
  delete from public.shared_attachments;
  if (select count(*) from public.deposit_reports) <> 1 or (select count(*) from public.shared_attachments) <> 2 then raise exception 'member deleted someone else''s report'; end if;
end $$;
select pg_temp.login('adv@example.com');
delete from public.shared_entries where paid_on = '2026-04-12';
delete from public.deposit_reports;
do $$ begin
  if (select count(*) from public.shared_attachments) <> 0 then raise exception 'attachments not removed with their record'; end if;
end $$;

select pg_temp.login('owner@example.com');
do $$ begin
  begin delete from public.members where name = '佐藤 春子'; raise exception 'member with shared records deleted';
  exception when foreign_key_violation then null; end;
end $$;
select pg_temp.login('stranger@example.com');
do $$ begin
  if (select count(*) from public.shared_entries) <> 0 then raise exception 'stranger can read the shared account'; end if;
end $$;
-- a rule kept for a contract: yearly month, link cleared (history kept) when the contract is deleted
select pg_temp.login('member@example.com');
insert into public.contracts (name, amount, cycle, shared_cost) values ('テスト保険', 20000, 'yearly', true);
insert into public.shared_rules (member_id, label, amount, start_ym, month_of_year, contract_id)
  select (select id from public.members where name = '佐藤 春子'), 'テスト保険', -20000, '2026-01', 5, id from public.contracts where name = 'テスト保険';
do $$ begin
  if not (select shared_cost from public.contracts where name = 'テスト保険') then raise exception 'shared_cost not stored'; end if;
  begin insert into public.shared_rules (member_id, label, amount, start_ym, month_of_year) select id, 'x', -1, '2026-01', 13 from public.members limit 1;
    raise exception 'bad month_of_year accepted'; exception when check_violation then null; end;
end $$;
delete from public.contracts where name = 'テスト保険';
do $$ begin
  if (select count(*) from public.shared_rules where label = 'テスト保険' and contract_id is null) <> 1 then
    raise exception 'rule lost or still linked after the contract was deleted';
  end if;
end $$;
select pg_temp.login('owner@example.com');
delete from public.shared_entries;
delete from public.shared_rules;
select pg_temp.login('member@example.com');

-- MoneyForward statement lines: members read/write, one row per MoneyForward ID, strangers see nothing
select pg_temp.login('member@example.com');
insert into public.transactions (mf_id, date, description, amount, institution) values ('mf-1', '2026-10-02', 'サンプル電力', -8000, '共用口座');
do $$ begin
  begin insert into public.transactions (mf_id, date, description, amount) values ('mf-1', '2026-10-03', 'x', -1);
    raise exception 'duplicate MoneyForward ID accepted'; exception when unique_violation then null; end;
  if (select created_by from public.transactions where mf_id = 'mf-1') is null then raise exception 'transaction not stamped'; end if;
  if exists (select 1 from public.audit_log where table_name = 'transactions') then raise exception 'statement lines must not fill the history'; end if;
end $$;
-- personal lines: settled by a one-off charge; deleting the charge puts the line back to pending
insert into public.shared_entries (member_id, ym, kind, label, amount)
  select id, '2026-10', 'charge', '個人負担の精算（1件）', 8000 from public.members where name = '佐藤 春子';
update public.transactions set personal_member_id = (select id from public.members where name = '佐藤 春子'), needs_review = false,
  settled_entry_id = (select id from public.shared_entries where label = '個人負担の精算（1件）') where mf_id = 'mf-1';
delete from public.shared_entries where label = '個人負担の精算（1件）';
do $$ begin
  if (select settled_entry_id from public.transactions where mf_id = 'mf-1') is not null then raise exception 'settlement link kept after the charge was deleted'; end if;
  if (select personal_member_id from public.transactions where mf_id = 'mf-1') is null then raise exception 'personal owner lost'; end if;
end $$;
update public.accounts set mf_name = '共用口座' where false;
update public.contracts set match_keywords = 'サンプル電力' where false;
select pg_temp.login('stranger@example.com');
do $$ begin
  if (select count(*) from public.transactions) <> 0 then raise exception 'stranger can read the statement'; end if;
end $$;
select pg_temp.login('member@example.com');
delete from public.transactions;

-- card type: only the listed values
select pg_temp.login('member@example.com');
insert into public.cards (name, kind, brand, last4) values ('テストデビット', 'デビット', 'VISA', '0001');
do $$ begin
  begin insert into public.cards (name, kind) values ('x', 'ポイント'); raise exception 'bad card kind accepted';
  exception when check_violation then null; end;
end $$;
delete from public.cards where name = 'テストデビット';

-- nicknames (unique) are shown as the actor; chores follow the same access rules and history
select pg_temp.login('owner@example.com');
update public.members set nickname = 'はる' where name = '佐藤 春子';
do $$ begin
  begin update public.members set nickname = 'はる' where name = '祖母'; raise exception 'duplicate nickname accepted';
  exception when unique_violation then null; end;
end $$;
select pg_temp.login('member@example.com');
insert into public.chores (name, category, cycle, schedule, times, minutes, assignee_type, assignee_id)
  select 'ゴミ出し', '住', 'week', '[2, 5]', 2, 5, 'member', id from public.members where name = '佐藤 春子';
update public.chores set minutes = 10;
do $$ begin
  if (select count(*) from public.chores) <> 1 then raise exception 'member cannot read chores'; end if;
  if (select actor_name from public.audit_log where table_name = 'chores' and action = 'update') <> 'はる' then
    raise exception 'actor nickname not used in the history';
  end if;
  if (select created_by from public.chores) is distinct from (select id from public.members where name = '佐藤 春子') then
    raise exception 'chore not stamped';
  end if;
  begin insert into public.chores (name, cycle) values ('x', 'hour'); raise exception 'bad cycle accepted';
  exception when check_violation then null; end;
  begin insert into public.chores (name, adjust) values ('x', 0); raise exception 'zero adjust accepted';
  exception when check_violation then null; end;
end $$;
select pg_temp.login('stranger@example.com');
do $$ begin
  if (select count(*) from public.chores) <> 0 then raise exception 'stranger can read chores'; end if;
  begin insert into public.chores (name) values ('hack'); raise exception 'stranger can add chores';
  exception when insufficient_privilege then null; end;
end $$;

-- changes made without a login (Supabase MCP / SQL editor) are recorded as the admin tool
reset role;
select pg_temp.login(null);
update public.accounts set memo = 'メモ';
do $$ begin
  if (select actor_name from public.audit_log order by id desc limit 1) <> '管理ツール' then raise exception 'tool actor wrong'; end if;
  if (select updated_by from public.accounts) is not null then raise exception 'tool change stamped as a member'; end if;
end $$;

-- the daily notification job (service_role) can do everything scripts/notify.mjs needs
set role service_role;
do $$ begin
  perform * from public.settings;
  perform * from public.push_subscriptions;
  perform * from public.cards;
  perform * from public.contracts;
  perform * from public.items;
  perform * from public.chores;
  perform * from public.members;
  perform * from public.notification_log;
  insert into public.notification_log (key) values ('test:key');
  delete from public.notification_log where key = 'test:key';
  delete from public.push_subscriptions where id = gen_random_uuid();
end $$;

-- お知らせ: a member sends messages as themselves, everyone sees delivered ones, the sender sees and
-- cancels their scheduled ones, system notices come from the job only
reset role;
delete from public.notices; -- the change notices of the records above are tested below
insert into public.notices (kind, key, title, body) values ('system', 'lowbal:2026-03-01', '残高不足', 'x');
set role authenticated;
select pg_temp.login('adv@example.com');
do $$ declare me uuid := public.current_member_id(); begin
  insert into public.notices (kind, from_member, title, body) values ('message', me, '今すぐ', '本文');
  insert into public.notices (kind, from_member, title, body, deliver_at) values ('message', me, '予約', '本文', now() + interval '1 day');
  begin insert into public.notices (kind, from_member, title) select 'message', id, 'なりすまし' from public.members where email = 'owner@example.com';
    raise exception 'member sent as someone else'; exception when insufficient_privilege then null; end;
  begin insert into public.notices (kind, from_member, title) values ('system', me, 'x');
    raise exception 'member wrote a system notice'; exception when insufficient_privilege then null; end;
  begin insert into public.notices (kind, title) values ('system', 'x');
    raise exception 'a member who is not an administrator wrote a system notice'; exception when insufficient_privilege then null; end;
  if (select count(*) from public.notices) <> 3 then raise exception 'sender does not see their notices'; end if;
  insert into public.notice_reads (notice_id, member_id) select id, me from public.notices where kind = 'system';
  update public.notice_reads set hidden = true;
  if not (select hidden from public.notice_reads) then raise exception 'cannot hide own notice'; end if;
end $$;
select pg_temp.login('owner@example.com');
do $$ begin
  if (select count(*) from public.notices) <> 2 then raise exception 'others see a scheduled message (or miss a delivered one)'; end if;
  if (select count(*) from public.notice_reads) <> 1 then raise exception 'read marks are not visible'; end if;
  update public.notice_reads set hidden = false;
  if not (select hidden from public.notice_reads) then raise exception 'changed someone else''s read mark'; end if;
  delete from public.notices where title = '今すぐ';
  delete from public.notice_reads;
  if (select count(*) from public.notices) <> 2 or (select count(*) from public.notice_reads) <> 1 then raise exception 'deleted someone else''s notice or read mark'; end if;
  begin insert into public.notice_reads (notice_id, member_id) select n.id, m.id from public.notices n, public.members m where m.email = 'adv@example.com' and n.kind = 'message';
    raise exception 'marked as read for someone else'; exception when insufficient_privilege then null; end;
end $$;
-- an administrator records a low balance found by a bank statement import
insert into public.notices (kind, key, title) values ('system', 'lowbal:2026-03-02', '残高不足');
reset role;
delete from public.notices where key = 'lowbal:2026-03-02';
set role authenticated;
select pg_temp.login('adv@example.com');
do $$ begin
  delete from public.notices where title = '予約';
  delete from public.notices where title = '今すぐ' and delivered_at is null;
  if (select count(*) from public.notices) <> 1 then raise exception 'sender cannot cancel a message'; end if;
end $$;
reset role;
update public.notices set delivered_at = now();
set role authenticated;
select pg_temp.login('adv@example.com');
do $$ begin
  delete from public.notices;
  if (select count(*) from public.notices) <> 1 then raise exception 'a delivered notice was deleted'; end if;
end $$;
reset role;
delete from public.notices;

-- 変更の回覧: budget, ratio, base amounts and records become one request per person and thing (10 minutes),
-- with the values before and after, for everyone to confirm; a new change asks everyone again
reset role;
delete from public.workflow_requests;
set role authenticated;
select pg_temp.login('owner@example.com');
do $$
declare
  haru uuid := (select id from public.members where name = '佐藤 春子');
  n public.workflow_requests;
begin
  insert into public.budget_years (year, income_monthly, ratio) values (2031, 170210, jsonb_build_object(haru, 299.6));
  insert into public.budgets (year, category, monthly) values (2031, '食費', 30000);
  update public.budgets set monthly = 35000 where year = 2031 and category = '食費';
  update public.budget_years set income_monthly = 180000, category_ratios = jsonb_build_array(jsonb_build_object('category', '水道・光熱費', 'subcategory', '電気代', 'ratio', jsonb_build_object(haru, 30), 'from', '2031-01')) where year = 2031;
  update public.budget_years set updated_at = now() where year = 2031; -- nothing changed: no line
  select * into n from public.workflow_requests where type_key = 'change';
  if (select count(*) from public.workflow_requests) <> 1 then raise exception 'one change request per person and year expected'; end if;
  -- asked of the others, people only: not who made it, not the administrator's account (2026-12-16)
  if n.title <> '2031年の予算・負担率が変わりました' or n.status <> 'open' or n.applicant is distinct from public.current_member_id()
     or public.current_member_id() = any (n.approvers)
     or exists (select 1 from public.members m where m.id = any (n.approvers) and m.role = 'admin')
     or cardinality(n.approvers) <> (select count(*) from public.members where active and email is not null and role <> 'admin') then raise exception 'change request fields: %', row_to_json(n); end if;
  if n.body not like '%二人の負担額の合計 月170,210円%' or n.body not like '%賃金・千円）：はる 299.6%' or n.body not like '%費目「食費」の予算 月30,000円 → 35,000円%'
     or n.body not like '%二人の負担額の合計 月170,210円 → 180,000円%' or n.body not like '%費目ごとの負担率：電気代 はる 30%（2031年1月から）%' then
    raise exception 'change request body: %', n.body;
  end if;
  begin perform public.wf_reply(n.id, 'acked', null); raise exception 'who made the change confirmed it';
  exception when insufficient_privilege then null; end;
  perform pg_catalog.set_config('test.chg', n.id::text, false);
end $$;
select pg_temp.login('adv@example.com'); -- a member (はる is an administrator by now)
do $$
declare
  rid uuid := current_setting('test.chg')::uuid;
begin
  begin perform public.wf_reply(rid, 'approved', null); raise exception 'approved a 回覧';
  exception when invalid_parameter_value then null; end;
  if public.wf_reply(rid, 'acked', 'みました') <> 'open' then raise exception 'one confirmation is not everyone'; end if;
end $$;
select pg_temp.login('owner@example.com');
do $$
declare
  haru uuid := (select id from public.members where name = '佐藤 春子');
  n public.workflow_requests;
begin
  select * into n from public.workflow_requests where id = current_setting('test.chg')::uuid;
  insert into public.shared_entries (member_id, ym, kind, label, amount, memo) values (haru, '2031-01', 'adjust', '精算', -81600, '理由');
  if (select body from public.workflow_requests where key like 'change:entries:%') <> '追加：はる 2031年1月 調整「精算」 −81,600円（理由）' then
    raise exception 'entry change: %', (select body from public.workflow_requests where key like 'change:entries:%');
  end if;
  update public.budgets set monthly = 36000 where year = 2031;
  if exists (select 1 from public.workflow_replies where request_id = n.id) then raise exception 'a new change must ask everyone again'; end if;
  insert into public.deposit_reports (member_id, paid_on, amount, memo) values (haru, '2031-01-25', 79560, '1月分');
  if (select body from public.workflow_requests where key like 'change:reports:%') <> '報告：はる 1/25 79,560円（1月分）' then
    raise exception 'deposit report: %', (select body from public.workflow_requests where key like 'change:reports:%');
  end if;
  -- the 申請書 opens the report itself and the month of the transfer
  if (select row(title, url, payload -> 'refs') from public.workflow_requests where key like 'change:reports:%')
     is distinct from row('はるが入金を報告しました'::text, '#/flow/member/2031-01'::text,
                          jsonb_build_array(jsonb_build_object('table', 'deposit_reports', 'id', (select id from public.deposit_reports where paid_on = '2031-01-25')))) then
    raise exception 'deposit report request: %', (select row_to_json(x) from public.workflow_requests x where key like 'change:reports:%');
  end if;
  if (select payload -> 'refs' -> 0 ->> 'table' from public.workflow_requests where key like 'change:entries:%') <> 'shared_entries' then
    raise exception 'entry change refs: %', (select payload from public.workflow_requests where key like 'change:entries:%');
  end if;
  delete from public.deposit_reports where paid_on = '2031-01-25';
  -- the same person's changes within 10 minutes stay one request: the refs and the history grow
  if (select jsonb_array_length(payload -> 'refs') from public.workflow_requests where key like 'change:reports:%') <> 2 then
    raise exception 'refs after a second change: %', (select payload from public.workflow_requests where key like 'change:reports:%');
  end if;
  if (select array_agg(e.action order by e.created_at) from public.workflow_events e join public.workflow_requests r on r.id = e.request_id
      where r.key like 'change:reports:%') <> array['submitted', 'changed'] then
    raise exception 'change history: %', (select array_agg(e.action) from public.workflow_events e join public.workflow_requests r on r.id = e.request_id where r.key like 'change:reports:%');
  end if;
  -- people never write requests or replies directly
  begin insert into public.workflow_requests (type_key, title) values ('circular', 'x'); raise exception 'request written directly';
  exception when insufficient_privilege then null; end;
  begin insert into public.workflow_replies (request_id, member_id, reply) values (n.id, public.current_member_id(), 'acked'); raise exception 'reply written directly';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
delete from public.workflow_requests;
delete from public.shared_entries where ym = '2031-01';
delete from public.budgets where year = 2031;
delete from public.budget_years where year = 2031;
delete from public.workflow_requests;

-- 相談・申請 (generic): everyone else answers; one 却下 ends it, everyone's 承認 decides it
set role authenticated;
select pg_temp.login('adv@example.com');
do $$
declare
  rid uuid;
begin
  rid := public.wf_submit('proposal', '洗濯機を買い替えたい', '10万円まで', '{}', null);
  if (select cardinality(approvers) from public.workflow_requests where id = rid) <> (select count(*) - 1 from public.members where active and email is not null) then
    raise exception 'a proposal goes to everyone else';
  end if;
  begin perform public.wf_reply(rid, 'approved', null); raise exception 'the applicant answered';
  exception when insufficient_privilege then null; end;
  perform pg_catalog.set_config('test.rid', rid::text, false);
end $$;
select pg_temp.login('owner@example.com');
do $$
declare
  rid uuid := current_setting('test.rid')::uuid;
begin
  if public.wf_reply(rid, 'rejected', '今月は無理') <> 'rejected' then raise exception 'one 却下 ends it'; end if;
  begin perform public.wf_reply(rid, 'approved', null); raise exception 'answered a decided request';
  exception when invalid_parameter_value then null; end;
end $$;

-- attachments of a request: the one who sent it while it waits (up to 3); everyone reads; fixed once decided
select pg_temp.login('adv@example.com');
do $$
declare
  rid uuid;
begin
  rid := public.wf_submit('proposal', '添付のテスト', null, '{}', null);
  insert into public.workflow_attachments (request_id, path, thumb_path)
    values (rid, 'requests/a.jpg', 'requests/a_t.jpg'), (rid, 'requests/b.jpg', 'requests/b_t.jpg'), (rid, 'requests/c.jpg', 'requests/c_t.jpg');
  begin insert into public.workflow_attachments (request_id, path, thumb_path) values (rid, 'requests/d.jpg', 'requests/d_t.jpg'); raise exception 'a fourth attachment';
  exception when insufficient_privilege then null; end;
  perform pg_catalog.set_config('test.rid2', rid::text, false);
end $$;
select pg_temp.login('owner@example.com');
do $$
declare
  rid uuid := current_setting('test.rid2')::uuid;
begin
  if (select count(*) from public.workflow_attachments where request_id = rid) <> 3 then raise exception 'others read the attachments'; end if;
  begin perform public.wf_reply(rid, 'rejected', ' '); raise exception 'rejected without a reason';
  exception when invalid_parameter_value then null; end;
  perform public.wf_reply(rid, 'rejected', '今回は見送り');
end $$;
select pg_temp.login('adv@example.com');
do $$
declare
  rid uuid := current_setting('test.rid2')::uuid;
begin
  delete from public.workflow_attachments where request_id = rid;
  begin insert into public.workflow_attachments (request_id, path, thumb_path) values (rid, 'requests/e.jpg', 'requests/e_t.jpg'); raise exception 'attached to a decided request';
  exception when insufficient_privilege then null; end;
  if (select count(*) from public.workflow_attachments where request_id = rid) <> 3 then raise exception 'attachments changed after the decision'; end if;
end $$;

-- 申請書 (2026-12-02): a number, a history with comments, 差し戻し (with a reason) and 再申請 by the applicant
select pg_temp.login('adv@example.com');
do $$
declare
  rid uuid;
  first_seq bigint;
begin
  rid := public.wf_submit('proposal', '旅行の予約', '1泊2日', '{}', null);
  select seq into first_seq from public.workflow_requests where id = rid;
  if first_seq is null then raise exception 'a request has no number'; end if;
  if (select seq from public.workflow_requests where id = public.wf_submit('circular', '番号のテスト', null, '{}', null)) <= first_seq then
    raise exception 'numbers do not grow';
  end if;
  if (select array_agg(action order by created_at) from public.workflow_events where request_id = rid) <> array['submitted'] then
    raise exception 'history of a new request: %', (select array_agg(action) from public.workflow_events where request_id = rid);
  end if;
  begin insert into public.workflow_events (request_id, action) values (rid, 'approved'); raise exception 'history written directly';
  exception when insufficient_privilege then null; end;
  perform pg_catalog.set_config('test.rid3', rid::text, false);
end $$;
select pg_temp.login('owner@example.com');
do $$
declare
  rid uuid := current_setting('test.rid3')::uuid;
begin
  begin perform public.wf_reply(rid, 'returned', '  '); raise exception 'sent back without a reason';
  exception when invalid_parameter_value then null; end;
  if public.wf_reply(rid, 'returned', '日程を書いてください') <> 'returned' then raise exception 'not sent back'; end if;
  if (select status from public.workflow_requests where id = rid) <> 'returned' then raise exception 'status after 差し戻し'; end if;
  begin perform public.wf_reply(rid, 'approved', null); raise exception 'answered a request that was sent back';
  exception when invalid_parameter_value then null; end;
  perform public.wf_comment(rid, '急ぎではありません');
  begin perform public.wf_comment(rid, ''); raise exception 'an empty comment';
  exception when invalid_parameter_value then null; end;
end $$;
select pg_temp.login('member@example.com');
do $$ begin
  -- not the applicant (and not an administrator, who may): not sent again
  if not public.is_admin() then
    begin perform public.wf_resubmit(current_setting('test.rid3')::uuid, 'x', null, '{}', null); raise exception 'someone else sent it again';
    exception when insufficient_privilege then null; end;
  end if;
  -- not on the request (and not an administrator): no comment
  if not public.is_admin() and not exists (select 1 from public.workflow_requests where id = current_setting('test.rid3')::uuid and public.current_member_id() = any (approvers)) then
    begin perform public.wf_comment(current_setting('test.rid3')::uuid, 'x'); raise exception 'a comment from outside';
    exception when insufficient_privilege then null; end;
  end if;
end $$;
select pg_temp.login('adv@example.com');
do $$
declare
  rid uuid := current_setting('test.rid3')::uuid;
begin
  -- while it was sent back, the applicant may change the attachments
  insert into public.workflow_attachments (request_id, path, thumb_path) values (rid, 'requests/r.jpg', 'requests/r_t.jpg');
  begin perform public.wf_resubmit(rid, ' ', null, '{}', null); raise exception 'sent again without a title';
  exception when invalid_parameter_value then null; end;
  perform public.wf_resubmit(rid, '旅行の予約（日程つき）', '1泊2日・3/20〜21', '{}', '日程を書きました');
  if (select row(status, title, body, pushed_at is null, result_pushed_at is null) from public.workflow_requests where id = rid)
     is distinct from row('open'::text, '旅行の予約（日程つき）'::text, '1泊2日・3/20〜21'::text, true, true) then
    raise exception 'after 再申請: %', (select row_to_json(x) from public.workflow_requests x where id = rid);
  end if;
  if exists (select 1 from public.workflow_replies where request_id = rid) then raise exception 'earlier answers still count'; end if;
  if (select array_agg(action order by created_at) from public.workflow_events where request_id = rid)
     <> array['submitted', 'returned', 'commented', 'resubmitted'] then
    raise exception 'history: %', (select array_agg(action order by created_at) from public.workflow_events where request_id = rid);
  end if;
  if (select comment from public.workflow_events where request_id = rid and action = 'returned') <> '日程を書いてください' then raise exception 'the reason is not kept'; end if;
  begin perform public.wf_resubmit(rid, 'y', null, '{}', null); raise exception 'sent again while it waits';
  exception when invalid_parameter_value then null; end;
end $$;
select pg_temp.login('owner@example.com');
do $$
declare
  rid uuid := current_setting('test.rid3')::uuid;
begin
  if public.wf_reply(rid, 'approved', null) <> (select case when cardinality(approvers) = 1 then 'done' else 'open' end from public.workflow_requests where id = rid) then
    raise exception 'answer after 再申請';
  end if;
  -- a request sent back can be withdrawn by the applicant
  perform pg_catalog.set_config('test.rid4', public.wf_submit('proposal', '取り下げのテスト', null, '{}', null)::text, false);
end $$;
select pg_temp.login('adv@example.com');
do $$
declare
  rid uuid := current_setting('test.rid4')::uuid;
begin
  perform public.wf_reply(rid, 'returned', '理由');
  if (select status from public.workflow_requests where id = rid) <> 'returned' then raise exception 'not sent back (2)'; end if;
end $$;
select pg_temp.login('owner@example.com');
do $$
declare
  rid uuid := current_setting('test.rid4')::uuid;
begin
  perform public.wf_withdraw(rid);
  if (select status from public.workflow_requests where id = rid) <> 'withdrawn' then raise exception 'a request sent back was not withdrawn'; end if;
  if not exists (select 1 from public.workflow_events where request_id = rid and action = 'withdrawn') then raise exception 'withdrawal not in the history'; end if;
end $$;

-- 家事の実施 and 個人間の支払い: the assignee asks the one who pays; approved = counted at the chore's value
reset role;
insert into public.chores (name, cycle, minutes, adjust, assignee_type, assignee_id, paid_by, prompt_hour)
  select '夕ご飯づくり', 'day', 60, 1.2, 'member', (select id from public.members where email = 'adv@example.com'), id, 17 from public.members where email = 'owner@example.com';
set role authenticated;
select pg_temp.login('adv@example.com');
do $$
declare
  c uuid := (select id from public.chores where name = '夕ご飯づくり');
  rid uuid;
  rid2 uuid;
begin
  rid := public.wf_submit('chore_done', null, null, jsonb_build_object('chore_id', c, 'date', '2031-02-01'), null);
  begin perform public.wf_submit('chore_done', null, null, jsonb_build_object('chore_id', c, 'date', '2031-02-01'), null); raise exception 'asked twice for a day';
  exception when unique_violation then null; end;
  perform public.wf_submit('chore_done', null, null, jsonb_build_object('chore_id', c, 'date', '2031-02-02', 'skip', true), null);
  if (select status from public.workflow_requests where payload ->> 'date' = '2031-02-02') <> 'withdrawn' then raise exception '「いいえ」 is not kept'; end if;
  begin perform public.wf_submit('chore_done', null, null, jsonb_build_object('chore_id', c, 'date', '2031-02-02', 'skip', true), null); raise exception 'いいえ twice for a day';
  exception when unique_violation then null; end;
  -- after a 「いいえ」 a 申請書 for that day only on purpose (「やっぱりやった」: after_skip); with one, no more 「いいえ」
  begin perform public.wf_submit('chore_done', null, null, jsonb_build_object('chore_id', c, 'date', '2031-02-02'), null); raise exception '申請書 crossed a いいえ';
  exception when unique_violation then null; end;
  rid2 := public.wf_submit('chore_done', null, null, jsonb_build_object('chore_id', c, 'date', '2031-02-02', 'after_skip', true), null);
  if (select payload ? 'after_skip' from public.workflow_requests where id = rid2) then raise exception 'after_skip kept in the payload'; end if;
  if (select status from public.workflow_requests where id = rid2) <> 'open' then raise exception 'no 申請書 after いいえ'; end if;
  begin perform public.wf_submit('chore_done', null, null, jsonb_build_object('chore_id', c, 'date', '2031-02-01', 'skip', true), null); raise exception 'いいえ after a 申請書';
  exception when unique_violation then null; end;
  perform public.wf_withdraw(rid2);
  perform pg_catalog.set_config('test.rid', rid::text, false);
end $$;
select pg_temp.login('member@example.com');
do $$ begin
  begin perform public.wf_reply(current_setting('test.rid')::uuid, 'approved', null); raise exception 'someone else approved';
  exception when insufficient_privilege then null; end;
  begin perform public.wf_submit('chore_done', null, null, jsonb_build_object('chore_id', (select id from public.chores where name = '夕ご飯づくり'), 'date', '2031-02-03'), null);
    if not public.is_admin() then raise exception 'not the assignee asked'; end if;
  exception when insufficient_privilege then null; end;
end $$;
select pg_temp.login('owner@example.com');
do $$
declare
  rid uuid := current_setting('test.rid')::uuid;
  adv uuid := (select id from public.members where email = 'adv@example.com');
  pid uuid;
begin
  if public.wf_reply(rid, 'approved', null) <> 'done' then raise exception 'the one who pays decides'; end if;
  if (select value from public.chore_records where request_id = rid) <> 1200 or (select done_on from public.chore_records where request_id = rid) <> '2031-02-01' then
    raise exception 'chore record: %', (select row_to_json(x) from public.chore_records x where request_id = rid);
  end if;
  pid := public.wf_submit('payment', null, null, jsonb_build_object('to', adv, 'amount', 1200, 'paid_on', '2031-02-05', 'memo', '2/1の分'), null);
  if (select title from public.workflow_requests where id = pid) <> '共通（管理者）から立替する人へ 1,200円を払いました（2/5）' then
    raise exception 'payment title: %', (select title from public.workflow_requests where id = pid);
  end if;
  perform pg_catalog.set_config('test.pid', pid::text, false);
end $$;
select pg_temp.login('adv@example.com');
do $$
declare
  pid uuid := current_setting('test.pid')::uuid;
begin
  if public.wf_reply(pid, 'approved', '受け取りました') <> 'done' then raise exception 'the receiver confirms'; end if;
  if (select amount from public.person_payments where request_id = pid) <> 1200 then raise exception 'payment not recorded'; end if;
  -- the applicant (or an administrator) cancels a done 家事の実施: it no longer counts
  perform public.wf_withdraw(current_setting('test.rid')::uuid);
  if (select cancelled_at from public.chore_records where request_id = current_setting('test.rid')::uuid) is null then raise exception 'cancel did not stop counting'; end if;
  begin insert into public.chore_records (chore_name, member_id, payer_id, done_on, value) select 'x', id, id, '2031-01-01', 1 from public.members limit 1;
    raise exception 'chore record written directly';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
delete from public.workflow_requests;
delete from public.chore_records;
delete from public.person_payments;
delete from public.chores where name = '夕ご飯づくり';

-- anonymous users get nothing
reset role;
set role anon;
do $$ begin
  begin perform * from public.accounts; raise exception 'anon can read accounts';
  exception when insufficient_privilege then null; end;
  begin perform * from public.members; raise exception 'anon can read members';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
do $$ begin
  if to_regclass('public.app_owner') is not null then raise exception 'new project has app_owner'; end if;
end $$;
select 'RLS tests passed' as result;
